class StencilError(Exception):
    """Base exception for stencilpy."""


class CellsError(StencilError):
    """Cells of a range hold values of the wrong type. ``cells`` has a message for each."""

    def __init__(self, field: str, cells: dict[str, str]) -> None:
        ref, message = next(iter(cells.items()))
        super().__init__(f"Field '{field}', {ref}: {message}")
        self.cells = cells


class VersionError(StencilError):
    """Discriminator cell value didn't match any known version."""


class ValidationError(StencilError):
    """Pydantic validation failed during extraction."""


class UncalculatedFormulaWarning(UserWarning):
    """A mapped cell holds a formula with no cached result, so it reads as empty."""
