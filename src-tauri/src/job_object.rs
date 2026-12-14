//! Windows Job Object 封装：确保宿主进程退出或异常崩溃时，操作系统自动终止后端子进程树。

#[cfg(windows)]
mod imp {
    use std::io;
    use std::mem::{size_of, zeroed};
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use std::ptr::{null, null_mut};

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    /// 持有 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 的 Windows Job Object RAII 句柄。
    #[derive(Debug)]
    pub struct JobObject {
        handle: HANDLE,
    }

    // Windows 内核 Job Object 句柄本身是线程安全的内核对象引用
    unsafe impl Send for JobObject {}
    unsafe impl Sync for JobObject {}

    impl JobObject {
        /// 创建一个配置了 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 的匿名 Job Object。
        pub fn new_kill_on_close() -> io::Result<Self> {
            let handle = unsafe { CreateJobObjectW(null(), null()) };
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }

            let job = Self { handle };

            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            let ok = unsafe {
                SetInformationJobObject(
                    job.handle,
                    JobObjectExtendedLimitInformation,
                    (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }

            Ok(job)
        }

        /// 将原生进程句柄加入该 Job Object 管理范围。
        pub fn assign_process_handle(&self, process_handle: HANDLE) -> io::Result<()> {
            if process_handle.is_null() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "process handle is null",
                ));
            }
            let ok = unsafe { AssignProcessToJobObject(self.handle, process_handle) };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }

        /// 将 `std::process::Child` 子进程加入该 Job Object。
        pub fn assign_child(&self, child: &Child) -> io::Result<()> {
            let raw = child.as_raw_handle() as HANDLE;
            self.assign_process_handle(raw)
        }

        /// 返回底层原始句柄是否非空（用于测试校验）。
        pub fn is_valid(&self) -> bool {
            !self.handle.is_null()
        }
    }

    impl Drop for JobObject {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                unsafe {
                    CloseHandle(self.handle);
                }
                self.handle = null_mut();
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use std::io;
    use std::process::Child;

    #[derive(Debug)]
    pub struct JobObject;

    impl JobObject {
        pub fn new_kill_on_close() -> io::Result<Self> {
            Ok(Self)
        }

        pub fn assign_child(&self, _child: &Child) -> io::Result<()> {
            Ok(())
        }

        pub fn is_valid(&self) -> bool {
            true
        }
    }
}

pub use imp::JobObject;

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[cfg(windows)]
    use std::os::windows::process::CommandExt;

    #[test]
    fn job_object_kills_assigned_child_on_drop() {
        let job = JobObject::new_kill_on_close().expect("create JobObject");
        assert!(job.is_valid());

        // 启动一个短暂等待的独立子进程验证 Job Object 绑定与 Drop 强杀
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "ping -n 30 127.0.0.1 >nul"]);
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

        let mut child = cmd.spawn().expect("spawn test child");
        job.assign_child(&child)
            .expect("assign child to JobObject");

        // 此时子进程应仍在运行
        assert!(
            child.try_wait().expect("try_wait").is_none(),
            "child should still be running before JobObject is dropped"
        );

        // 释放 JobObject 句柄，OS 应立即终止子进程
        drop(job);

        let status = child.wait().expect("wait after job drop");
        assert!(!status.success() || status.code().is_some());
    }
}
