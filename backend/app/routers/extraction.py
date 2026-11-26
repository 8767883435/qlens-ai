from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from ..config import UPLOAD_DIR
from ..database import get_db
from ..models import DIM_TYPES, TOL_TYPES, Drawing, DrawingDimension, User, utcnow
from ..schemas import CropOcrRequest, DimensionCreate, DimensionOut, DimensionUpdate
from ..security import current_user, log_activity
from ..services.extractor import engine_capabilities, extract_dimensions_from_file, extract_from_cropped_region
from ..services.tolerance import (
    ISO_2768_ANGULAR_DEFAULT,
    ISO_2768_CHAMFER_RADIUS,
    ISO_2768_LINEAR,
    resolve_dimension_tolerance,
)

router = APIRouter(prefix="/api/drawings", tags=["extraction"])


def _dim_out(d: DrawingDimension) -> DimensionOut:
    out = DimensionOut.model_validate(d)
    if d.verifier:
        out.verified_by_name = d.verifier.full_name or d.verifier.username
    return out


def _recalculate_drawing_metrics(db: Session, drawing: Drawing) -> None:
    dims = db.scalars(
        select(DrawingDimension).where(DrawingDimension.drawing_id == drawing.id)
    ).all()
    if not dims:
        drawing.extraction_accuracy = None
        return

    auto_dims = [d for d in dims if d.source in ("pdf_text", "ocr")]
    if auto_dims:
        clean = sum(1 for d in auto_dims if d.verified and not d.needs_verification)
        verified_any = sum(1 for d in auto_dims if d.verified)
        if verified_any > 0:
            drawing.extraction_accuracy = round((clean / len(auto_dims)) * 100.0, 1)
        else:
            avg_conf = sum(d.confidence for d in auto_dims) / len(auto_dims)
            drawing.extraction_accuracy = round(avg_conf * 100.0, 1)
    else:
        drawing.extraction_accuracy = 100.0

    unverified = any(not d.verified for d in dims)
    if unverified:
        if drawing.status in ("uploaded", "verified"):
            drawing.status = "pending_verification"
    else:
        if drawing.status in ("uploaded", "pending_verification"):
            drawing.status = "verified"


def _renumber_items(db: Session, drawing_id: int) -> None:
    dims = db.scalars(
        select(DrawingDimension)
        .where(DrawingDimension.drawing_id == drawing_id)
        .order_by(DrawingDimension.page_no.asc(), DrawingDimension.item_no.asc(), DrawingDimension.id.asc())
    ).all()
    for idx, dim in enumerate(dims, start=1):
        dim.item_no = idx


@router.get("/extraction/capabilities")
def get_capabilities(_: User = Depends(current_user)):
    return engine_capabilities()


@router.get("/tolerances/iso2768")
def get_iso2768_tables(_: User = Depends(current_user)):
    return {
        "linear": [{"min": lo, "max": hi, "values": vals} for lo, hi, vals in ISO_2768_LINEAR],
        "chamfer_radius": [{"min": lo, "max": hi, "values": vals} for lo, hi, vals in ISO_2768_CHAMFER_RADIUS],
        "angular": ISO_2768_ANGULAR_DEFAULT,
    }


@router.get("/{drawing_id}/dimensions", response_model=list[DimensionOut])
def list_dimensions(drawing_id: int, db: Session = Depends(get_db), _: User = Depends(current_user)):
    drawing = db.get(Drawing, drawing_id)
    if not drawing:
        raise HTTPException(404, "Drawing not found.")
    dims = db.scalars(
        select(DrawingDimension)
        .where(DrawingDimension.drawing_id == drawing_id)
        .order_by(DrawingDimension.item_no.asc(), DrawingDimension.id.asc())
    ).all()
    dirty = False
    for d in dims:
        if not d.tol_source:
            resolve_dimension_tolerance(d, drawing.general_tolerance)
            dirty = True
    if dirty:
        db.commit()
    return [_dim_out(d) for d in dims]


@router.post("/{drawing_id}/extract", response_model=list[DimensionOut])
def run_ai_extraction(
    drawing_id: int,
    replace_existing: bool = Query(default=True),
    db: Session = Depends(get_db),
    user: User = Depends(current_user),
):
    drawing = db.get(Drawing, drawing_id)
    if not drawing or not drawing.file_path:
        raise HTTPException(404, "Drawing not found.")

    path = (UPLOAD_DIR / drawing.file_path).resolve()
    if path.parent != UPLOAD_DIR.resolve() or not path.is_file():
        raise HTTPException(404, "Drawing file missing on disk.")

    extracted = extract_dimensions_from_file(path)

    if replace_existing:
        db.execute(delete(DrawingDimension).where(DrawingDimension.drawing_id == drawing.id))
        start_no = 1
    else:
        existing = db.scalars(
            select(DrawingDimension).where(DrawingDimension.drawing_id == drawing.id)
        ).all()
        start_no = len(existing) + 1

    for offset, item in enumerate(extracted):
        dim = DrawingDimension(
            drawing_id=drawing.id,
            item_no=start_no + offset,
            page_no=item.page_no,
            quantity=item.quantity or 1,
            dim_type=item.dim_type,
            raw_text=item.raw_text,
            nominal=item.nominal,
            nominal_text=item.nominal_text,
            unit=item.unit,
            tol_type=item.tol_type,
            upper_tol=item.upper_tol,
            lower_tol=item.lower_tol,
            gdt_symbol=item.gdt_symbol,
            gdt_datum=item.gdt_datum,
            zone_or_note=item.zone_or_note,
            source=item.source,
            confidence=item.confidence,
            needs_verification=item.needs_verification,
            verified=False,
            bbox_x=item.bbox[0] if item.bbox else None,
            bbox_y=item.bbox[1] if item.bbox else None,
            bbox_w=item.bbox[2] if item.bbox else None,
            bbox_h=item.bbox[3] if item.bbox else None,
            balloon_x=item.balloon_x,
            balloon_y=item.balloon_y,
        )
        resolve_dimension_tolerance(dim, drawing.general_tolerance)
        db.add(dim)

    db.flush()
    _recalculate_drawing_metrics(db, drawing)
    drawing.updated_at = utcnow()
    db.commit()

    dims = db.scalars(
        select(DrawingDimension)
        .where(DrawingDimension.drawing_id == drawing.id)
        .order_by(DrawingDimension.item_no.asc())
    ).all()
    flagged = sum(1 for d in dims if d.needs_verification)
    log_activity(
        db,
        user,
        "dimensions_extracted",
        f"{drawing.drawing_no or drawing.original_filename}: {len(dims)} extracted & ballooned ({flagged} flagged)",
    )
    return [_dim_out(d) for d in dims]


@router.post("/{drawing_id}/dimensions/crop-ocr", response_model=DimensionOut, status_code=201)
def crop_region_ocr(
    drawing_id: int,
    body: CropOcrRequest,
    db: Session = Depends(get_db),
    user: User = Depends(current_user),
):
    """Run auto-OCR on a manually dragged rectangle on the drawing and add the captured item & balloon."""
    drawing = db.get(Drawing, drawing_id)
    if not drawing or not drawing.file_path:
        raise HTTPException(404, "Drawing not found.")
    path = (UPLOAD_DIR / drawing.file_path).resolve()
    if path.parent != UPLOAD_DIR.resolve() or not path.is_file():
        raise HTTPException(404, "Drawing file missing on disk.")

    item = extract_from_cropped_region(path, page_no=body.page_no, crop_box=(body.x, body.y, body.w, body.h))
    existing_count = len(
        db.scalars(select(DrawingDimension).where(DrawingDimension.drawing_id == drawing.id)).all()
    )

    dim = DrawingDimension(
        drawing_id=drawing.id,
        item_no=existing_count + 1,
        page_no=item.page_no,
        quantity=item.quantity or 1,
        dim_type=item.dim_type,
        raw_text=item.raw_text,
        nominal=item.nominal,
        nominal_text=item.nominal_text,
        unit=item.unit,
        tol_type=item.tol_type,
        upper_tol=item.upper_tol,
        lower_tol=item.lower_tol,
        gdt_symbol=item.gdt_symbol,
        gdt_datum=item.gdt_datum,
        zone_or_note=item.zone_or_note,
        source="ocr",
        confidence=item.confidence,
        needs_verification=False,
        verified=True,
        verified_by=user.id,
        bbox_x=item.bbox[0] if item.bbox else None,
        bbox_y=item.bbox[1] if item.bbox else None,
        bbox_w=item.bbox[2] if item.bbox else None,
        bbox_h=item.bbox[3] if item.bbox else None,
        balloon_x=item.balloon_x,
        balloon_y=item.balloon_y,
    )
    resolve_dimension_tolerance(dim, drawing.general_tolerance)
    db.add(dim)
    db.flush()
    _recalculate_drawing_metrics(db, drawing)
    drawing.updated_at = utcnow()
    db.commit()
    db.refresh(dim)
    log_activity(db, user, "crop_ocr_added", f"{drawing.drawing_no}: balloon #{dim.item_no} '{dim.nominal_text}'")
    return _dim_out(dim)


@router.post("/{drawing_id}/dimensions", response_model=DimensionOut, status_code=201)
def add_manual_dimension(
    drawing_id: int,
    body: DimensionCreate,
    db: Session = Depends(get_db),
    user: User = Depends(current_user),
):
    drawing = db.get(Drawing, drawing_id)
    if not drawing:
        raise HTTPException(404, "Drawing not found.")
    if body.dim_type not in DIM_TYPES:
        raise HTTPException(400, f"Invalid dimension type. Choose from: {', '.join(DIM_TYPES)}.")
    if body.tol_type not in TOL_TYPES:
        raise HTTPException(400, f"Invalid tolerance type. Choose from: {', '.join(TOL_TYPES)}.")

    existing_count = len(
        db.scalars(select(DrawingDimension).where(DrawingDimension.drawing_id == drawing.id)).all()
    )
    nom_txt = body.nominal_text.strip() or (str(body.nominal) if body.nominal is not None else "")
    bx = body.balloon_x if body.balloon_x is not None else 0.12
    by = body.balloon_y if body.balloon_y is not None else min(0.92, 0.10 + existing_count * 0.04)

    dim = DrawingDimension(
        drawing_id=drawing.id,
        item_no=existing_count + 1,
        page_no=body.page_no,
        quantity=body.quantity or 1,
        dim_type=body.dim_type,
        raw_text=body.raw_text.strip() or nom_txt,
        nominal=body.nominal,
        nominal_text=nom_txt,
        unit=body.unit.strip() or "mm",
        tol_type=body.tol_type,
        upper_tol=body.upper_tol,
        lower_tol=body.lower_tol,
        gdt_symbol=body.gdt_symbol.strip(),
        gdt_datum=body.gdt_datum.strip(),
        zone_or_note=body.zone_or_note.strip(),
        source="manual",
        confidence=1.0,
        needs_verification=not body.verified,
        verified=body.verified,
        verified_by=user.id if body.verified else None,
        bbox_x=body.bbox_x,
        bbox_y=body.bbox_y,
        bbox_w=body.bbox_w,
        bbox_h=body.bbox_h,
        balloon_x=round(bx, 4),
        balloon_y=round(by, 4),
    )
    resolve_dimension_tolerance(dim, drawing.general_tolerance)
    db.add(dim)
    db.flush()
    _recalculate_drawing_metrics(db, drawing)
    drawing.updated_at = utcnow()
    db.commit()
    db.refresh(dim)
    log_activity(db, user, "dimension_added", f"{drawing.drawing_no}: balloon #{dim.item_no} ({dim.nominal_text})")
    return _dim_out(dim)


@router.patch("/{drawing_id}/dimensions/{dim_id}", response_model=DimensionOut)
def update_dimension(
    drawing_id: int,
    dim_id: int,
    body: DimensionUpdate,
    db: Session = Depends(get_db),
    user: User = Depends(current_user),
):
    drawing = db.get(Drawing, drawing_id)
    dim = db.get(DrawingDimension, dim_id)
    if not drawing or not dim or dim.drawing_id != drawing.id:
        raise HTTPException(404, "Dimension not found.")

    data = body.model_dump(exclude_unset=True)
    if "dim_type" in data and data["dim_type"] not in DIM_TYPES:
        raise HTTPException(400, "Invalid dimension type.")
    if "tol_type" in data and data["tol_type"] not in TOL_TYPES:
        raise HTTPException(400, "Invalid tolerance type.")

    for k, v in data.items():
        setattr(dim, k, v.strip() if isinstance(v, str) else v)

    if data.get("verified") is True:
        dim.verified_by = user.id
        dim.needs_verification = False
    elif data.get("verified") is False:
        dim.verified_by = None

    resolve_dimension_tolerance(dim, drawing.general_tolerance)
    db.flush()
    _recalculate_drawing_metrics(db, drawing)
    drawing.updated_at = utcnow()
    db.commit()
    db.refresh(dim)
    return _dim_out(dim)


@router.post("/{drawing_id}/tolerances/apply-iso2768", response_model=list[DimensionOut])
def apply_iso2768_to_drawing(
    drawing_id: int,
    general_tolerance: str = Query(default=""),
    db: Session = Depends(get_db),
    user: User = Depends(current_user),
):
    drawing = db.get(Drawing, drawing_id)
    if not drawing:
        raise HTTPException(404, "Drawing not found.")

    if general_tolerance.strip():
        drawing.general_tolerance = general_tolerance.strip()[:60]
    elif not drawing.general_tolerance:
        drawing.general_tolerance = "ISO 2768-mK"

    dims = db.scalars(
        select(DrawingDimension)
        .where(DrawingDimension.drawing_id == drawing.id)
        .order_by(DrawingDimension.item_no.asc())
    ).all()

    general_updated = 0
    for d in dims:
        if d.tol_type == "general":
            general_updated += 1
        resolve_dimension_tolerance(d, drawing.general_tolerance)

    drawing.updated_at = utcnow()
    db.commit()
    log_activity(
        db,
        user,
        "tolerances_resolved",
        f"{drawing.drawing_no or drawing.original_filename}: applied {drawing.general_tolerance} ({general_updated} general items; explicit/limit preserved)",
    )
    return [_dim_out(d) for d in dims]


@router.post("/{drawing_id}/dimensions/renumber", response_model=list[DimensionOut])
def renumber_balloons(
    drawing_id: int,
    mode: str = Query(default="spatial"),
    db: Session = Depends(get_db),
    user: User = Depends(current_user),
):
    drawing = db.get(Drawing, drawing_id)
    if not drawing:
        raise HTTPException(404, "Drawing not found.")

    dims = db.scalars(
        select(DrawingDimension).where(DrawingDimension.drawing_id == drawing.id)
    ).all()

    if mode == "spatial":
        dims.sort(
            key=lambda d: (
                d.page_no,
                round(d.balloon_y if d.balloon_y is not None else (d.bbox_y or 0.5), 2),
                round(d.balloon_x if d.balloon_x is not None else (d.bbox_x or 0.5), 2),
                d.id,
            )
        )
    else:
        dims.sort(key=lambda d: (d.item_no, d.id))

    for idx, d in enumerate(dims, start=1):
        d.item_no = idx

    drawing.status = "ballooned"
    drawing.updated_at = utcnow()
    db.commit()
    log_activity(db, user, "balloons_renumbered", f"{drawing.drawing_no or drawing.original_filename}: {len(dims)} balloons")
    return [_dim_out(d) for d in dims]


@router.post("/{drawing_id}/dimensions/verify-all", response_model=list[DimensionOut])
def verify_all_dimensions(
    drawing_id: int,
    include_flagged: bool = Query(default=False),
    db: Session = Depends(get_db),
    user: User = Depends(current_user),
):
    drawing = db.get(Drawing, drawing_id)
    if not drawing:
        raise HTTPException(404, "Drawing not found.")

    dims = db.scalars(
        select(DrawingDimension)
        .where(DrawingDimension.drawing_id == drawing.id)
        .order_by(DrawingDimension.item_no.asc())
    ).all()

    verified_count = 0
    for d in dims:
        if not d.verified and (include_flagged or not d.needs_verification):
            d.verified = True
            d.needs_verification = False
            d.verified_by = user.id
            verified_count += 1

    _recalculate_drawing_metrics(db, drawing)
    drawing.updated_at = utcnow()
    db.commit()
    log_activity(
        db,
        user,
        "dimensions_verified",
        f"{drawing.drawing_no or drawing.original_filename}: verified {verified_count} items",
    )
    return [_dim_out(d) for d in dims]


@router.delete("/{drawing_id}/dimensions/{dim_id}")
def delete_dimension(
    drawing_id: int,
    dim_id: int,
    db: Session = Depends(get_db),
    user: User = Depends(current_user),
):
    drawing = db.get(Drawing, drawing_id)
    dim = db.get(DrawingDimension, dim_id)
    if not drawing or not dim or dim.drawing_id != drawing.id:
        raise HTTPException(404, "Dimension not found.")

    label = dim.nominal_text or dim.raw_text
    db.delete(dim)
    db.flush()
    _renumber_items(db, drawing.id)
    _recalculate_drawing_metrics(db, drawing)
    drawing.updated_at = utcnow()
    db.commit()
    log_activity(db, user, "dimension_deleted", f"{drawing.drawing_no}: removed '{label}'")
    return {"ok": True}
