"""veta — a decision module: it answers, journals what was asked, and learns in a reviewed cycle."""

from .contract import PREFIX, VetaError
from .engine import Engine

__all__ = ["Engine", "VetaError", "PREFIX"]