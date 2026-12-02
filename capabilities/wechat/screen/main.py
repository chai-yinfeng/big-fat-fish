"""Entry point: python3 -I /opt/wxscreen/main.py --config /etc/wxscreen.json

-I keeps the environment and the current directory out of sys.path, so the
driver's own directory is added explicitly."""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from loop import main  # noqa: E402

if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
