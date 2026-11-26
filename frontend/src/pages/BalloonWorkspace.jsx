import { useEffect, useRef, useState } from "react";
import { api, download, fetchBlobUrl } from "../api.js";

const DIM_TYPE_LABELS = {
  linear: "Linear",
  diameter: "Diameter (Ø)",
  radius: "Radius (R)",
  angle: "Angle (°)",
  thread: "Thread",
  chamfer: "Chamfer",
  gdt: "GD&T",
  surface_finish: "Surface Finish",
  note: "Note",
};

export default function BalloonWorkspace({
  activeDrawing,
  onSelectDrawing,
  onOpenLibrary,
  isPopupWindow = false,
  autoExtractOnOpen = false,
  onClosePopup,
}) {
  const [drawings, setDrawings] = useState([]);
  const [dims, setDims] = useState([]);
  const [previewUrl, setPreviewUrl] = useState("");
  const [page, setPage] = useState(1);

  const [selectedId, setSelectedId] = useState(null);
  // Modes: "drag_balloon" | "crop_ocr" | "place_balloon"
  const [interactionMode, setInteractionMode] = useState("drag_balloon");
  const [showBoxes, setShowBoxes] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [balloonSize, setBalloonSize] = useState(26);

  const canvasRef = useRef(null);
  const templateInputRef = useRef(null);
  const [draggingBalloonId, setDraggingBalloonId] = useState(null);

  // Drag-to-crop OCR selection box state
  const [cropStart, setCropStart] = useState(null);
  const [cropCurrent, setCropCurrent] = useState(null);

  // Click-to-place balloon modal state
  const [pendingPoint, setPendingPoint] = useState(null);
  const [newCallout, setNewCallout] = useState("");
  const [newQty, setNewQty] = useState(1);
  const [newType, setNewType] = useState("linear");

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");

  useEffect(() => {
    api("/drawings")
      .then((list) => {
        setDrawings(list);
        if (!activeDrawing && list.length > 0) {
          onSelectDrawing(list[0]);
        }
      })
      .catch((e) => setError(e.message));
  }, []);

  useEffect(() => {
    setError("");
    setMsg("");
    setSelectedId(null);
    setPendingPoint(null);
    setCropStart(null);
    setCropCurrent(null);
    setPage(1);
    setZoom(1);
    if (!activeDrawing) {
      setDims([]);
      setPreviewUrl("");
      return;
    }
    setBalloonSize(activeDrawing.balloon_size || 26);
    api(`/drawings/${activeDrawing.id}/dimensions`)
      .then((existingDims) => {
        setDims(existingDims);
        if (autoExtractOnOpen && existingDims.length === 0) {
          runExtractionInternal(activeDrawing, true);
        }
      })
      .catch((e) => setError(e.message));
  }, [activeDrawing, autoExtractOnOpen]);

  useEffect(() => {
    let revoked = false;
    let cleanUrl = "";
    if (!activeDrawing) {
      setPreviewUrl("");
      return;
    }
    fetchBlobUrl(`/drawings/${activeDrawing.id}/preview?page=${page}`)
      .then((url) => {
        if (revoked) {
          URL.revokeObjectURL(url);
        } else {
          cleanUrl = url;
          setPreviewUrl(url);
        }
      })
      .catch((e) => setError(e.message));
    return () => {
      revoked = true;
      if (cleanUrl) URL.revokeObjectURL(cleanUrl);
    };
  }, [activeDrawing, page]);

  async function refreshAll(targetDrawing = activeDrawing) {
    if (!targetDrawing) return;
    const [d, list] = await Promise.all([
      api(`/drawings/${targetDrawing.id}`),
      api(`/drawings/${targetDrawing.id}/dimensions`),
    ]);
    onSelectDrawing(d);
    setDims(list);
  }

  async function runExtractionInternal(targetDrawing, silentIfNoDims = false) {
    setBusy(true);
    setError("");
    try {
      const extracted = await api(`/drawings/${targetDrawing.id}/extract?replace_existing=true`, {
        method: "POST",
      });
      setDims(extracted);
      const d = await api(`/drawings/${targetDrawing.id}`);
      onSelectDrawing(d);
      if (!silentIfNoDims || extracted.length > 0) {
        setMsg(`Captured ${extracted.length} dimensions & notes with sequential balloons.`);
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleSizeChange(nextSize) {
    const sz = Number(nextSize);
    setBalloonSize(sz);
    if (!activeDrawing) return;
    try {
      const updated = await api(`/drawings/${activeDrawing.id}`, {
        method: "PATCH",
        body: { balloon_size: sz },
      });
      onSelectDrawing(updated);
    } catch (e) {
      setError(e.message);
    }
  }

  function clientToNormalized(e) {
    const el = canvasRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const nx = Math.min(0.99, Math.max(0.01, (e.clientX - rect.left) / rect.width));
    const ny = Math.min(0.99, Math.max(0.01, (e.clientY - rect.top) / rect.height));
    return { x: +nx.toFixed(4), y: +ny.toFixed(4) };
  }

  function onBalloonMouseDown(e, dim) {
    if (interactionMode === "crop_ocr") return;
    e.stopPropagation();
    e.preventDefault();
    setSelectedId(dim.id);
    setDraggingBalloonId(dim.id);
  }

  function onCanvasMouseDown(e) {
    if (!activeDrawing) return;
    const pt = clientToNormalized(e);
    if (!pt) return;

    if (interactionMode === "crop_ocr") {
      e.preventDefault();
      setCropStart(pt);
      setCropCurrent(pt);
      return;
    }

    if (interactionMode === "place_balloon") {
      setPendingPoint(pt);
      setNewCallout("");
      setNewQty(1);
    }
  }

  function onStageMouseMove(e) {
    if (draggingBalloonId) {
      const pt = clientToNormalized(e);
      if (!pt) return;
      setDims((prev) =>
        prev.map((d) => (d.id === draggingBalloonId ? { ...d, balloon_x: pt.x, balloon_y: pt.y } : d))
      );
      return;
    }

    if (cropStart) {
      const pt = clientToNormalized(e);
      if (pt) setCropCurrent(pt);
    }
  }

  async function onStageMouseUp() {
    if (draggingBalloonId && activeDrawing) {
      const moved = dims.find((d) => d.id === draggingBalloonId);
      setDraggingBalloonId(null);
      if (moved) {
        try {
          await api(`/drawings/${activeDrawing.id}/dimensions/${moved.id}`, {
            method: "PATCH",
            body: { balloon_x: moved.balloon_x, balloon_y: moved.balloon_y },
          });
        } catch (e) {
          setError(e.message);
        }
      }
      return;
    }

    if (cropStart && cropCurrent && activeDrawing) {
      const x0 = Math.min(cropStart.x, cropCurrent.x);
      const y0 = Math.min(cropStart.y, cropCurrent.y);
      const w = Math.abs(cropCurrent.x - cropStart.x);
      const h = Math.abs(cropCurrent.y - cropStart.y);
      setCropStart(null);
      setCropCurrent(null);

      if (w < 0.008 && h < 0.008) return;
      setBusy(true);
      setError("");
      setMsg("");
      try {
        const added = await api(`/drawings/${activeDrawing.id}/dimensions/crop-ocr`, {
          method: "POST",
          body: {
            page_no: page,
            x: x0,
            y: y0,
            w: Math.max(0.015, w),
            h: Math.max(0.015, h),
          },
        });
        await refreshAll();
        setSelectedId(added.id);
        setMsg(`Auto-OCR captured "${added.nominal_text || added.raw_text}" and added Balloon #${added.item_no}.`);
      } catch (err) {
        setError(err.message);
      } finally {
        setBusy(false);
      }
    }
  }

  async function createPlacedBalloon(e) {
    e.preventDefault();
    if (!pendingPoint || !activeDrawing) return;
    setBusy(true);
    setError("");
    try {
      const numVal = parseFloat(newCallout.replace(/[^0-9.\-]/g, ""));
      await api(`/drawings/${activeDrawing.id}/dimensions`, {
        method: "POST",
        body: {
          page_no: page,
          quantity: Math.max(1, Number(newQty) || 1),
          dim_type: newType,
          nominal_text: newCallout.trim(),
          nominal: Number.isFinite(numVal) ? numVal : null,
          tol_type: "general",
          verified: true,
          balloon_x: pendingPoint.x,
          balloon_y: pendingPoint.y,
        },
      });
      setPendingPoint(null);
      setNewCallout("");
      setNewQty(1);
      setInteractionMode("drag_balloon");
      await refreshAll();
      setMsg("New numbered border-only balloon added.");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function renumberSequential() {
    if (!activeDrawing) return;
    setBusy(true);
    setError("");
    setMsg("");
    try {
      const updated = await api(`/drawings/${activeDrawing.id}/dimensions/renumber?mode=spatial`, {
        method: "POST",
      });
      setDims(updated);
      const d = await api(`/drawings/${activeDrawing.id}`);
      onSelectDrawing(d);
      setMsg("All balloons renumbered sequentially (1 to " + updated.length + ") and drawing marked Ballooned.");
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function reExtractAndBalloon() {
    if (!activeDrawing) return;
    if (dims.length > 0 && !window.confirm("Re-run AI extraction and reset balloon positions on this drawing?")) {
      return;
    }
    await runExtractionInternal(activeDrawing, false);
  }

  async function deleteItem(dim) {
    if (!activeDrawing) return;
    setError("");
    try {
      await api(`/drawings/${activeDrawing.id}/dimensions/${dim.id}`, { method: "DELETE" });
      await refreshAll();
    } catch (e) {
      setError(e.message);
    }
  }

  async function handleUploadTemplate(file) {
    if (!file || !activeDrawing) return;
    setBusy(true);
    setError("");
    setMsg("");
    try {
      const fd = new FormData();
      fd.append("file", file);
      await api(`/drawings/${activeDrawing.id}/inspection-template`, { method: "POST", formData: fd });
      await refreshAll();
      setMsg(`Uploaded inspection template: ${file.name}. Export will scan headings and fill your template.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function exportBalloonedPdf() {
    if (!activeDrawing) return;
    setBusy(true);
    setError("");
    setMsg("");
    try {
      const slug = (activeDrawing.drawing_no || "drawing").replace(/[^A-Za-z0-9_.-]+/g, "_");
      const rev = (activeDrawing.revision || "0").replace(/[^A-Za-z0-9_.-]+/g, "_");
      const fname = `${slug}_Rev${rev}_Ballooned.pdf`;
      await download(`/drawings/${activeDrawing.id}/reports/ballooned-pdf`, fname);
      setMsg(`Exported ${fname}.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function exportInspectionPlanFromWindow() {
    if (!activeDrawing) return;
    setBusy(true);
    setError("");
    setMsg("");
    try {
      let plan = await api(`/drawings/${activeDrawing.id}/inspection-plan`);
      if (plan.length === 0 && dims.length > 0) {
        plan = await api(`/drawings/${activeDrawing.id}/inspection-plan/generate`, { method: "POST" });
      }
      const slug = (activeDrawing.drawing_no || "drawing").replace(/[^A-Za-z0-9_.-]+/g, "_");
      const rev = (activeDrawing.revision || "0").replace(/[^A-Za-z0-9_.-]+/g, "_");
      const fname = activeDrawing.template_filename
        ? `${activeDrawing.template_filename.replace(/\.xlsx$/i, "")}_Filled.xlsx`
        : `${slug}_Rev${rev}_InspectionPlan.xlsx`;
      await download(`/drawings/${activeDrawing.id}/reports/inspection-plan-excel`, fname);
      await refreshAll();
      setMsg(`Exported inspection plan Excel: ${fname}`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const pageDims = dims.filter((d) => d.page_no === page);
  const activeCropRect =
    cropStart && cropCurrent
      ? {
          left: Math.min(cropStart.x, cropCurrent.x) * 100,
          top: Math.min(cropStart.y, cropCurrent.y) * 100,
          width: Math.abs(cropCurrent.x - cropStart.x) * 100,
          height: Math.abs(cropCurrent.y - cropStart.y) * 100,
        }
      : null;

  return (
    <section>
      <div className="page-head">
        <h1>{isPopupWindow ? "Drawing Ballooning & Export Window" : "Ballooning Workspace"}</h1>
        <div className="btn-row" style={{ marginTop: 0 }}>
          {activeDrawing && (
            <>
              <button type="button" className="primary" disabled={busy} onClick={exportBalloonedPdf}>
                Export Ballooned PDF
              </button>
              <button type="button" className="primary" disabled={busy} onClick={exportInspectionPlanFromWindow}>
                Export Inspection Plan
              </button>
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => templateInputRef.current?.click()}
              >
                {activeDrawing.template_filename ? `Template: ${activeDrawing.template_filename}` : "Upload Excel Template"}
              </button>
              <input
                ref={templateInputRef}
                type="file"
                accept=".xlsx"
                style={{ display: "none" }}
                onChange={(e) => {
                  handleUploadTemplate(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
            </>
          )}
          {!isPopupWindow && (
            <>
              <select
                aria-label="Select active drawing"
                style={{ width: "auto", minWidth: "210px" }}
                value={activeDrawing?.id || ""}
                onChange={(e) => {
                  const found = drawings.find((d) => d.id === Number(e.target.value));
                  if (found) onSelectDrawing(found);
                }}
              >
                {drawings.length === 0 && <option value="">No drawings uploaded</option>}
                {drawings.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.drawing_no || d.original_filename} (Rev {d.revision || "0"})
                  </option>
                ))}
              </select>
              <button type="button" className="secondary" onClick={onOpenLibrary}>
                Drawing Library
              </button>
            </>
          )}
          {isPopupWindow && onClosePopup && (
            <button type="button" className="secondary" onClick={onClosePopup}>
              Close Window
            </button>
          )}
        </div>
      </div>

      {!activeDrawing ? (
        <div className="sheet pad">
          <p className="muted">Select or upload a drawing to begin ballooning.</p>
        </div>
      ) : (
        <div className="workspace-extract">
          <div className="sheet viewer-card">
            <div className="viewer-bar">
              <div className="viewer-group">
                <button
                  type="button"
                  className={`tool-btn ${interactionMode === "drag_balloon" ? "active" : ""}`}
                  onClick={() => setInteractionMode("drag_balloon")}
                >
                  Move Balloons
                </button>
                <button
                  type="button"
                  className={`tool-btn ${interactionMode === "crop_ocr" ? "active" : ""}`}
                  onClick={() => {
                    setInteractionMode("crop_ocr");
                    setPendingPoint(null);
                  }}
                >
                  Drag-Select Auto-OCR
                </button>
                <button
                  type="button"
                  className={`tool-btn ${interactionMode === "place_balloon" ? "active" : ""}`}
                  onClick={() => {
                    setInteractionMode("place_balloon");
                    setPendingPoint(null);
                  }}
                >
                  + Manual Balloon
                </button>
                <button type="button" className="tool-btn" disabled={busy} onClick={renumberSequential}>
                  Renumber 1…N
                </button>
                <button type="button" className="tool-btn" disabled={busy} onClick={reExtractAndBalloon}>
                  Auto-Extract All
                </button>
              </div>

              <div className="viewer-group">
                <label style={{ flexDirection: "row", alignItems: "center", gap: ".35rem", margin: 0, fontSize: ".8rem" }}>
                  Size
                  <input
                    type="range"
                    min="18"
                    max="42"
                    value={balloonSize}
                    onChange={(e) => handleSizeChange(e.target.value)}
                    style={{ width: "64px", padding: 0 }}
                  />
                </label>
                <button type="button" className="tool-btn" onClick={() => setShowBoxes((b) => !b)}>
                  {showBoxes ? "Hide Boxes" : "Show Boxes"}
                </button>
                <button type="button" className="tool-btn" onClick={() => setZoom((z) => Math.max(0.5, +(z - 0.25).toFixed(2)))}>
                  −
                </button>
                <span className="zoom-readout">{Math.round(zoom * 100)}%</span>
                <button type="button" className="tool-btn" onClick={() => setZoom((z) => Math.min(3, +(z + 0.25).toFixed(2)))}>
                  +
                </button>
              </div>
            </div>

            {pendingPoint && (
              <form
                onSubmit={createPlacedBalloon}
                style={{
                  display: "flex",
                  gap: ".5rem",
                  flexWrap: "wrap",
                  alignItems: "center",
                  padding: ".55rem .75rem",
                  background: "#FBF3F1",
                  borderBottom: "1px solid #E5B8B2",
                }}
              >
                <strong style={{ fontSize: ".85rem" }}>Balloon #{dims.length + 1}:</strong>
                <input
                  className="mini-input"
                  style={{ width: "62px" }}
                  type="number"
                  min="1"
                  value={newQty}
                  onChange={(e) => setNewQty(e.target.value)}
                  title="Quantity (e.g. 2 for 2X)"
                />
                <select
                  className="mini-input"
                  style={{ width: "auto" }}
                  value={newType}
                  onChange={(e) => setNewType(e.target.value)}
                >
                  {Object.entries(DIM_TYPE_LABELS).map(([k, l]) => (
                    <option key={k} value={k}>
                      {l}
                    </option>
                  ))}
                </select>
                <input
                  className="mini-input"
                  style={{ width: "160px" }}
                  value={newCallout}
                  onChange={(e) => setNewCallout(e.target.value)}
                  placeholder="Dimension e.g. Ø20 or 20"
                  autoFocus
                  required
                />
                <button type="submit" className="primary" style={{ padding: ".3rem .7rem" }} disabled={busy}>
                  Add
                </button>
                <button type="button" className="link" onClick={() => setPendingPoint(null)}>
                  Cancel
                </button>
              </form>
            )}

            <div
              className={`viewer-stage ${interactionMode === "crop_ocr" || interactionMode === "place_balloon" ? "placing" : ""}`}
              style={{ overflow: "auto", padding: ".75rem" }}
              onMouseMove={onStageMouseMove}
              onMouseUp={onStageMouseUp}
              onMouseLeave={onStageMouseUp}
            >
              {previewUrl ? (
                <div
                  ref={canvasRef}
                  className="sheet-canvas"
                  onMouseDown={onCanvasMouseDown}
                  style={{
                    width: `${zoom * 100}%`,
                    maxWidth: zoom === 1 ? "100%" : "none",
                  }}
                >
                  <img
                    src={previewUrl}
                    alt="Ballooned engineering drawing"
                    style={{ width: "100%", height: "auto" }}
                  />

                  {/* Leader lines connecting dimension boxes to balloon circles */}
                  <svg
                    viewBox="0 0 100 100"
                    preserveAspectRatio="none"
                    style={{
                      position: "absolute",
                      inset: 0,
                      width: "100%",
                      height: "100%",
                      pointerEvents: "none",
                    }}
                  >
                    {pageDims.map((d) => {
                      if (
                        d.bbox_x === null ||
                        d.bbox_y === null ||
                        d.balloon_x === null ||
                        d.balloon_y === null
                      ) {
                        return null;
                      }
                      const bx1 = (d.bbox_x + (d.bbox_w || 0.03)) * 100;
                      const byMid = (d.bbox_y + (d.bbox_h || 0.02) / 2) * 100;
                      const cx = d.balloon_x * 100;
                      const cy = d.balloon_y * 100;
                      const strokeCol = d.verified ? "#2F7D5B" : "#C93A28";
                      return (
                        <line
                          key={`ln-${d.id}`}
                          x1={bx1}
                          y1={byMid}
                          x2={cx}
                          y2={cy}
                          stroke={strokeCol}
                          strokeWidth="0.22"
                        />
                      );
                    })}
                  </svg>

                  {pageDims.map((d) => (
                    <div key={d.id}>
                      {showBoxes && d.bbox_x !== null && d.bbox_y !== null && (
                        <div
                          className={`dim-highlight ${d.verified ? "ok" : ""} ${selectedId === d.id ? "on" : ""}`}
                          style={{
                            left: `${d.bbox_x * 100}%`,
                            top: `${d.bbox_y * 100}%`,
                            width: `${(d.bbox_w || 0.03) * 100}%`,
                            height: `${(d.bbox_h || 0.02) * 100}%`,
                          }}
                        />
                      )}

                      {d.balloon_x !== null && d.balloon_y !== null && (
                        <div
                          className={`draw-balloon ${d.verified ? "ok" : ""} ${selectedId === d.id ? "on" : ""}`}
                          onMouseDown={(e) => onBalloonMouseDown(e, d)}
                          title={`#${d.item_no}: ${(d.quantity || 1) > 1 ? `${d.quantity}x ` : ""}${d.nominal_text || d.raw_text}`}
                          style={{
                            left: `${d.balloon_x * 100}%`,
                            top: `${d.balloon_y * 100}%`,
                            width: `${balloonSize}px`,
                            height: `${balloonSize}px`,
                            fontSize: `${Math.max(10, Math.round(balloonSize * 0.46))}px`,
                          }}
                        >
                          {d.item_no}
                        </div>
                      )}
                    </div>
                  ))}

                  {activeCropRect && (
                    <div
                      className="crop-box-live"
                      style={{
                        left: `${activeCropRect.left}%`,
                        top: `${activeCropRect.top}%`,
                        width: `${activeCropRect.width}%`,
                        height: `${activeCropRect.height}%`,
                      }}
                    />
                  )}
                </div>
              ) : (
                <div className="viewer-empty">Loading drawing sheet…</div>
              )}
            </div>
          </div>

          <div className="sheet pad">
            <div className="page-head" style={{ marginBottom: ".5rem" }}>
              <h2 style={{ margin: 0 }}>Ballooned Dimension & Note Table ({dims.length})</h2>
              {(activeDrawing.page_count || 1) > 1 && (
                <div className="viewer-group">
                  <button type="button" className="tool-btn" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                    Prev Page
                  </button>
                  <span className="zoom-readout">
                    {page}/{activeDrawing.page_count}
                  </span>
                  <button
                    type="button"
                    className="tool-btn"
                    disabled={page >= activeDrawing.page_count}
                    onClick={() => setPage((p) => p + 1)}
                  >
                    Next Page
                  </button>
                </div>
              )}
            </div>

            <p className="muted" style={{ fontSize: ".83rem", marginTop: 0 }}>
              Use <strong>Drag-Select Auto-OCR</strong> to drag a box over any uncaptured dimension or note—OCR runs automatically and adds it with a sequential balloon.
            </p>

            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            {msg && (
              <p className="ok" role="status">
                {msg}
              </p>
            )}

            {dims.length === 0 ? (
              <p className="muted">
                No balloons yet. Click <strong>Auto-Extract All</strong> above the drawing to capture all dimensions and notes automatically.
              </p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Balloon</th>
                    <th>Qty</th>
                    <th>Type</th>
                    <th>Dimension / Note</th>
                    <th>Tolerance</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {dims.map((d) => (
                    <tr
                      key={d.id}
                      onClick={() => {
                        setSelectedId(d.id);
                        if (d.page_no !== page) setPage(d.page_no);
                      }}
                      className={selectedId === d.id ? "row-on" : ""}
                    >
                      <td>
                        <span className={`balloon-sm ${d.verified ? "ok" : ""}`}>{d.item_no}</span>
                      </td>
                      <td className="num">{d.quantity || 1}x</td>
                      <td>
                        <span className="badge">{DIM_TYPE_LABELS[d.dim_type] || d.dim_type}</span>
                      </td>
                      <td>
                        <strong>{d.nominal_text || d.raw_text}</strong>
                        {d.unit && d.dim_type !== "note" && d.dim_type !== "angle" ? ` ${d.unit}` : ""}
                        {d.zone_or_note && (
                          <div className="muted" style={{ fontSize: ".75rem" }}>
                            {d.zone_or_note}
                          </div>
                        )}
                      </td>
                      <td>
                        {d.upper_tol !== null && d.lower_tol !== null
                          ? `+${d.upper_tol} / ${d.lower_tol}`
                          : d.tol_source || "—"}
                      </td>
                      <td className="acts" onClick={(e) => e.stopPropagation()}>
                        <button className="link danger" onClick={() => deleteItem(d)}>
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
