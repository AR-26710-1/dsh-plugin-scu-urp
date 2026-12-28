"""
全局轻量 OCR 引擎单例管理器
将 auth_hub、urp_client、course_grabber 三处原本各自独立实例化的 ddddocr
收敛为进程内唯一的线程安全懒加载单例；同时延迟 import ddddocr，
避免服务冷启动时提前加载 onnxruntime / numpy 等重型依赖。

加固要点：
- 注入 Pillow 10+ Image.ANTIALIAS 兼容补丁（避免 ddddocr 旧版抛 AttributeError）
- 移除全局 sys.stdout 替换，避免多线程日志竞态吞没
- 异常捕获扩大至 (ImportError, OSError, RuntimeError)，Windows 缺 VC++ DLL 时准确负缓存
- 使用 _LockedOcrWrapper + _ocr_infer_lock 保护单实例 ONNX 推理线程安全与 GIL 抖动
"""
import importlib.util
import threading
from typing import Any, Optional

_ocr_lock = threading.Lock()
_ocr_infer_lock = threading.Lock()
_ocr_instance: Any = None
_ddddocr_unavailable = False


class _LockedOcrWrapper:
    """线程安全 OCR 实例包装器，兼容调用方直接访问 .classification(...)"""

    def __init__(self, inner: Any):
        self._inner = inner

    def classification(self, img_bytes: bytes, *args: Any, **kwargs: Any) -> str:
        with _ocr_infer_lock:
            return self._inner.classification(img_bytes, *args, **kwargs)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


def _patch_pillow_antialias() -> None:
    """兼容 Pillow>=10 移除 Image.ANTIALIAS 的问题"""
    try:
        from PIL import Image  # type: ignore

        if not hasattr(Image, "ANTIALIAS"):
            resampling = getattr(Image, "Resampling", None)
            if resampling is not None and hasattr(resampling, "LANCZOS"):
                Image.ANTIALIAS = resampling.LANCZOS
    except Exception:
        pass


def get_ocr() -> Optional[_LockedOcrWrapper]:
    """获取进程内共享的线程安全 ddddocr 实例（模块导入与实例化均懒加载）"""
    global _ocr_instance, _ddddocr_unavailable
    if _ocr_instance is not None or _ddddocr_unavailable:
        return _ocr_instance

    with _ocr_lock:
        if _ocr_instance is None and not _ddddocr_unavailable:
            try:
                _patch_pillow_antialias()
                import ddddocr  # type: ignore

                raw_ocr = ddddocr.DdddOcr(show_ad=False)
                _ocr_instance = _LockedOcrWrapper(raw_ocr)
            except (ImportError, OSError, RuntimeError) as exc:
                print(f"[OCR] ddddocr 初始化不可用（已置负缓存）: {exc}")
                _ddddocr_unavailable = True
                return None
    return _ocr_instance


def get_ocr_instance() -> Optional[_LockedOcrWrapper]:
    """语义化别名：获取带推理互斥锁的 OCR 包装实例"""
    return get_ocr()


def classify_captcha(img_bytes: bytes) -> str:
    """线程安全识别验证码字节流；引擎不可用或识别异常时返回空串"""
    ocr = get_ocr()
    if ocr is None or not img_bytes:
        return ""
    try:
        res = ocr.classification(img_bytes)
        return str(res or "")
    except Exception as exc:
        print(f"[OCR] 验证码识别异常: {exc}")
        return ""


def is_ocr_available() -> bool:
    """检查当前环境是否支持 OCR（不触发重型模块导入）"""
    if _ocr_instance is not None:
        return True
    if _ddddocr_unavailable:
        return False
    return importlib.util.find_spec("ddddocr") is not None
