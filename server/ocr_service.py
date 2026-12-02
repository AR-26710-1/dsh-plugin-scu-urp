"""
全局轻量 OCR 引擎单例管理器
将 auth_hub、urp_client、course_grabber 三处原本各自独立实例化的 ddddocr
收敛为进程内唯一的线程安全懒加载单例；同时延迟 import ddddocr，
避免服务冷启动时提前加载 onnxruntime / numpy 等重型依赖。
"""
import importlib.util
import io
import sys
import threading

_ocr_lock = threading.Lock()
_ocr_instance = None
_ddddocr_unavailable = False


def get_ocr():
    """获取进程内共享的 ddddocr 实例（模块导入与实例化均线程安全懒加载）"""
    global _ocr_instance, _ddddocr_unavailable
    if _ocr_instance is not None or _ddddocr_unavailable:
        return _ocr_instance

    with _ocr_lock:
        if _ocr_instance is None and not _ddddocr_unavailable:
            try:
                import ddddocr
            except ImportError:
                _ddddocr_unavailable = True
                return None

            old_stdout = sys.stdout
            try:
                sys.stdout = io.StringIO()
                _ocr_instance = ddddocr.DdddOcr(show_ad=False)
            finally:
                sys.stdout = old_stdout
    return _ocr_instance


def is_ocr_available() -> bool:
    """检查当前环境是否支持 OCR（不触发重型模块导入）"""
    if _ocr_instance is not None:
        return True
    if _ddddocr_unavailable:
        return False
    return importlib.util.find_spec("ddddocr") is not None
