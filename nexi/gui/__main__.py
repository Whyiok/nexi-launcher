"""``python -m nexi.gui`` runs the same native workspace as launcher_native.py."""

import sys

from .app import main

if __name__ == "__main__":
    sys.exit(main())
