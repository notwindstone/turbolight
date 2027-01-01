#!/usr/bin/env python3
"""Run Turbolight's checkout-local tools."""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent / "scripts"))
from workflow import main

main(sys.argv[1:])
