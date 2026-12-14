"""
插件版本读取与 GitHub 自动更新检查引擎
特性：
- 严格区分插件包版本 (package.json / marketplace.json) 与后端内部契约版本 (state.APP_VERSION)
- 多级降级探测：GitHub Latest Release -> GitHub Tags -> raw package.json
- 6 小时线程安全内存缓存 + 4 秒超时 + 离线优雅降级，绝不阻塞插件启动或业务请求
"""
import datetime
import json
import os
import re
import threading
import time
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

import requests

from path_utils import get_base_dir

_DEFAULT_REPO = "AR-26710-1/dsh-plugin-scu-urp"
_CACHE_TTL_SECONDS = 21600.0  # 6 小时成功缓存
_RE_GITHUB_REPO = re.compile(r"github\.com[:/]([^/\s]+/[^/\s.#?]+)")
_RE_SEMVER = re.compile(r"^[vV]?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$")

_UPDATE_LOCK = threading.RLock()
_CACHED_RESULT: Optional[Dict[str, Any]] = None
_CACHED_AT: float = 0.0
_CACHED_LOCAL_VER: str = ""


def _get_repo_root() -> Path:
    return get_base_dir().parent


def _extract_repo_slug(repo_field: Any) -> str:
    raw = ""
    if isinstance(repo_field, str):
        raw = repo_field.strip()
    elif isinstance(repo_field, dict):
        raw = str(repo_field.get("url") or "").strip()
    if not raw:
        return _DEFAULT_REPO
    m = _RE_GITHUB_REPO.search(raw)
    if m:
        slug = m.group(1).strip()
        if slug.endswith(".git"):
            slug = slug[:-4]
        if "/" in slug:
            return slug
    if "/" in raw and "://" not in raw and not raw.startswith("git@"):
        return raw.strip("/")
    return _DEFAULT_REPO


def get_local_plugin_meta() -> Dict[str, str]:
    """读取本地插件包版本号与 GitHub 仓库路径（不触碰 state.APP_VERSION）"""
    root = _get_repo_root()
    version = ""
    repo_slug = _DEFAULT_REPO

    for fname in ("package.json", "marketplace.json"):
        fpath = root / fname
        if not fpath.is_file():
            continue
        try:
            payload = json.loads(fpath.read_text(encoding="utf-8"))
        except Exception:
            continue
        if not isinstance(payload, dict):
            continue
        if not version and payload.get("version"):
            version = str(payload["version"]).strip().lstrip("vV")
        if payload.get("repository"):
            repo_slug = _extract_repo_slug(payload["repository"])
        if version:
            break

    if not version:
        env_version = os.environ.get("SCU_APP_VERSION", "").strip().lstrip("vV")
        if env_version:
            version = env_version

    if not version:
        version = "0.0.0"

    return {
        "version": version,
        "repo": repo_slug,
        "repoUrl": f"https://github.com/{repo_slug}",
    }


def parse_semver(ver: str) -> Optional[Tuple[Tuple[int, int, int], str]]:
    """解析语义化版本号，返回 ((major, minor, patch), pre_release)"""
    if not ver:
        return None
    m = _RE_SEMVER.match(str(ver).strip())
    if not m:
        return None
    major = int(m.group(1))
    minor = int(m.group(2) or 0)
    patch = int(m.group(3) or 0)
    pre = (m.group(4) or "").strip()
    return (major, minor, patch), pre


def compare_semver(ver_a: str, ver_b: str) -> int:
    """比较两个语义化版本：ver_a > ver_b 返回 1，相等返回 0，小于返回 -1"""
    pa = parse_semver(ver_a)
    pb = parse_semver(ver_b)
    if pa is None and pb is None:
        return 0
    if pa is None:
        return -1
    if pb is None:
        return 1

    nums_a, pre_a = pa
    nums_b, pre_b = pb
    if nums_a != nums_b:
        return 1 if nums_a > nums_b else -1

    if pre_a == pre_b:
        return 0
    # 主次修订号相同时，无预发布后缀的正式版高于预发布版
    if not pre_a:
        return 1
    if not pre_b:
        return -1
    return 1 if pre_a > pre_b else -1


def is_newer_version(latest: str, current: str) -> bool:
    """判断 latest 是否严格高于 current"""
    return compare_semver(latest, current) > 0


def _probe_github_update(repo: str, current_version: str) -> Dict[str, Any]:
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "dsh-plugin-scu-urp-updater",
    }

    # 1. 优先查询 GitHub Latest Release
    try:
        resp = requests.get(
            f"https://api.github.com/repos/{repo}/releases/latest",
            headers=headers,
            timeout=4,
        )
        if resp.status_code == 200:
            data = resp.json()
            tag_name = str(data.get("tag_name") or "").strip()
            if tag_name and parse_semver(tag_name) is not None:
                latest_ver = tag_name.lstrip("vV")
                body = str(data.get("body") or "").strip()
                if len(body) > 1500:
                    body = body[:1497].rstrip() + "..."
                return {
                    "checked": True,
                    "hasUpdate": is_newer_version(latest_ver, current_version),
                    "latestVersion": latest_ver,
                    "releaseName": str(data.get("name") or tag_name).strip(),
                    "releaseNotes": body,
                    "releaseUrl": str(data.get("html_url") or f"https://github.com/{repo}/releases/tag/{tag_name}").strip(),
                    "publishedAt": str(data.get("published_at") or "").strip(),
                    "source": "release",
                    "error": "",
                }
    except Exception:
        pass

    # 2. 降级查询 GitHub Tags 列表
    try:
        resp = requests.get(
            f"https://api.github.com/repos/{repo}/tags?per_page=10",
            headers=headers,
            timeout=4,
        )
        if resp.status_code == 200:
            tags = resp.json()
            if isinstance(tags, list):
                valid_tags = [
                    str(t.get("name") or "").strip()
                    for t in tags
                    if isinstance(t, dict) and parse_semver(str(t.get("name") or "")) is not None
                ]
                if valid_tags:
                    best_tag = valid_tags[0]
                    for t in valid_tags[1:]:
                        if compare_semver(t, best_tag) > 0:
                            best_tag = t
                    latest_ver = best_tag.lstrip("vV")
                    return {
                        "checked": True,
                        "hasUpdate": is_newer_version(latest_ver, current_version),
                        "latestVersion": latest_ver,
                        "releaseName": best_tag,
                        "releaseNotes": "",
                        "releaseUrl": f"https://github.com/{repo}/releases/tag/{best_tag}",
                        "publishedAt": "",
                        "source": "tag",
                        "error": "",
                    }
    except Exception:
        pass

    # 3. 最终降级读取 main 分支 package.json
    try:
        resp = requests.get(
            f"https://raw.githubusercontent.com/{repo}/main/package.json",
            headers={"User-Agent": "dsh-plugin-scu-urp-updater"},
            timeout=4,
        )
        if resp.status_code == 200:
            pkg = resp.json()
            raw_ver = str(pkg.get("version") or "").strip() if isinstance(pkg, dict) else ""
            if raw_ver and parse_semver(raw_ver) is not None:
                latest_ver = raw_ver.lstrip("vV")
                return {
                    "checked": True,
                    "hasUpdate": is_newer_version(latest_ver, current_version),
                    "latestVersion": latest_ver,
                    "releaseName": f"v{latest_ver}",
                    "releaseNotes": "",
                    "releaseUrl": f"https://github.com/{repo}",
                    "publishedAt": "",
                    "source": "package",
                    "error": "",
                }
    except Exception:
        pass

    return {
        "checked": False,
        "hasUpdate": False,
        "latestVersion": "",
        "releaseName": "",
        "releaseNotes": "",
        "releaseUrl": f"https://github.com/{repo}",
        "publishedAt": "",
        "source": "error",
        "error": "暂时无法连接 GitHub 检查更新，请稍后重试",
    }


def clear_update_cache() -> None:
    """清空更新检查缓存（供测试或版本变更后使用）"""
    global _CACHED_RESULT, _CACHED_AT, _CACHED_LOCAL_VER
    with _UPDATE_LOCK:
        _CACHED_RESULT = None
        _CACHED_AT = 0.0
        _CACHED_LOCAL_VER = ""


def check_plugin_update(force_refresh: bool = False) -> Dict[str, Any]:
    """检查插件是否有可用的 GitHub 新版本（带 6 小时成功缓存）"""
    global _CACHED_RESULT, _CACHED_AT, _CACHED_LOCAL_VER
    meta = get_local_plugin_meta()
    current_version = meta["version"]
    repo = meta["repo"]
    repo_url = meta["repoUrl"]

    now_mono = time.monotonic()
    if not force_refresh:
        with _UPDATE_LOCK:
            if (
                _CACHED_RESULT is not None
                and _CACHED_LOCAL_VER == current_version
                and (now_mono - _CACHED_AT) <= _CACHE_TTL_SECONDS
            ):
                return {**_CACHED_RESULT, "cached": True}

    probe = _probe_github_update(repo, current_version)
    checked_at = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    result = {
        "success": True,
        "currentVersion": current_version,
        "repo": repo,
        "repoUrl": repo_url,
        "checkedAt": checked_at,
        "cached": False,
        **probe,
    }

    if result["checked"]:
        with _UPDATE_LOCK:
            _CACHED_RESULT = dict(result)
            _CACHED_AT = time.monotonic()
            _CACHED_LOCAL_VER = current_version

    return result
