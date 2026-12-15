"""Cut contours for glue tabs on the built-in folding nets."""

from .region_shapes import edges


def glue_tabs(template_faces):
    """Map each tabbed edge (sorted endpoints) to its open three-cut contour.

    Coordinates use the template's unit-edge space. The paired signed seam IDs
    identify the same edge on the folded solid. The positive side owns the
    flap when those two edges are separate in the flat pattern.
    """
    seams = {
        seam: (tuple(a), tuple(b))
        for face in template_faces
        for seam, (a, b) in zip(face["seams"], edges(face["points"]), strict=True)
    }
    tabs = {}
    for seam, (a, b) in seams.items():
        if seam < 0 or (b, a) == seams[-seam]:
            continue  # A coincident pair in the flat pattern is already a hinge.
        dx, dy = b[0] - a[0], b[1] - a[1]
        # Faces have clockwise winding in paper coordinates (+y down).
        # The bevel leaves clearance even inside the triangular faces.
        depth, bevel = .16, .29
        flap = (a,
                (a[0] + bevel * dx + depth * dy, a[1] + bevel * dy - depth * dx),
                (b[0] - bevel * dx + depth * dy, b[1] - bevel * dy - depth * dx),
                b)
        key = tuple(sorted((a, b)))
        tabs[key] = flap if a == key[0] else flap[::-1]
    return tabs
