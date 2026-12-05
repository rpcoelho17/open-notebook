"""Launcher entrypoint for the Surreal Commands background worker."""

import sys
from pathlib import Path
from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
load_dotenv(ROOT / ".env")

from surreal_commands.cli.worker import main  # noqa: E402

if __name__ == "__main__":
    sys.argv = [
        "surreal-commands-worker",
        "--import-modules",
        "commands",
        "--max-tasks",
        "5",
    ]
    main()
