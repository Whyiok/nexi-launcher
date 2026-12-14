"""pywebview bridge mixins composed into :class:`LauncherApi`."""

from .base import BaseApi
from .setup import SetupApi
from .profiles import ProfilesApi
from .accounts import AccountsApi
from .nexi import NexiApi
from .shared import SharedApi
from .create import CreateApi
from .mods import ModsApi
from .optimize import OptimizeApi
from .content import ContentApi
from .loaders import LoadersApi
from .skins import SkinsApi
from .diagnostics import DiagnosticsApi
from .files import FilesApi
from .home import HomeApi
from .manage import ManageApi
from .plugins import PluginsApi
from .background import BackgroundApi
from .launch import LaunchApi
from .window import WindowApi
from .update import UpdateApi
from .vcs import VcsApi


class LauncherApi(
    BaseApi,
    SetupApi,
    ProfilesApi,
    AccountsApi,
    NexiApi,
    SharedApi,
    CreateApi,
    ModsApi,
    OptimizeApi,
    ContentApi,
    LoadersApi,
    SkinsApi,
    DiagnosticsApi,
    FilesApi,
    HomeApi,
    ManageApi,
    PluginsApi,
    BackgroundApi,
    LaunchApi,
    WindowApi,
    UpdateApi,
    VcsApi,
):
    """State and commands exposed to the page as ``window.pywebview.api``."""
