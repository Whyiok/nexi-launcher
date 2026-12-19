"""Native Qt mode of Nexi Launcher.

Run ``python launcher_native.py`` for a desktop workspace built with Qt widgets
instead of the pywebview page. It reuses the same backend, instances and
settings; ``launcher.py`` and the whole ``webui`` stay untouched.
"""

import sys
from pathlib import Path

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from nexi.gui.app import main

if __name__ == "__main__":
    sys.exit(main())
