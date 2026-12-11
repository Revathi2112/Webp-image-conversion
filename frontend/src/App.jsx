import { useEffect, useRef, useState } from "react";

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || "http://localhost:5000";
const MAX_FILE_SIZE = 3 * 1024 * 1024;
const ALLOWED_EXTENSIONS = [
  ".jpg", ".jpeg", ".png", ".webp", ".gif", ".tif", ".tiff", ".avif", ".svg", ".heic", ".heif"
];

const IMAGES_PER_PAGE = 5;

function getPageNumbers(currentPage, totalPages) {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, index) => index + 1);
  }

  const pages = [1];
  if (currentPage > 3) pages.push("...");

  const start = Math.max(2, currentPage - 1);
  const end = Math.min(totalPages - 1, currentPage + 1);

  for (let i = start; i <= end; i += 1) {
    pages.push(i);
  }

  if (currentPage < totalPages - 2) pages.push("...");
  pages.push(totalPages);

  return pages;
}

export default function App() {
  const [file, setFile] = useState(null);
  const [localPreview, setLocalPreview] = useState("");
  const [previewFailed, setPreviewFailed] = useState(false);
  const [uploadedImage, setUploadedImage] = useState(null);
  const [statusMessage, setStatusMessage] = useState("");
  const [images, setImages] = useState([]);
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState({
    page: 1,
    limit: IMAGES_PER_PAGE,
    totalImages: 0,
    totalPages: 1,
    hasNextPage: false,
    hasPrevPage: false
  });
  const [loading, setLoading] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
const [error, setError] = useState("");
  const [galleryError, setGalleryError] = useState("");
  const [viewedImage, setViewedImage] = useState(null);
  const fileInputRef = useRef(null);

  useEffect(() => {
    return () => {
      if (localPreview) URL.revokeObjectURL(localPreview);
    };
  }, [localPreview]);

  useEffect(() => {
    if (!viewedImage) return;
    function onKeyDown(event) {
      if (event.key === "Escape") {
        setViewedImage(null);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [viewedImage]);

  async function loadImages(targetPage = page) {
    try {
      setGalleryError("");
      const response = await fetch(
        `${API_BASE_URL}/api/images?page=${targetPage}&limit=${IMAGES_PER_PAGE}`
      );
      const data = await response.json();
      if (response.ok) {
        setImages(data.images || []);
        if (data.pagination) {
          setPagination(data.pagination);
          setPage(data.pagination.page);
        }
      }
    } catch {
      // The upload screen remains usable; the backend may not be running yet.
    }
  }

  useEffect(() => {
    loadImages(1);
  }, []);

  function hasAllowedExtension(fileName) {
    const lower = (fileName || "").toLowerCase();
    return ALLOWED_EXTENSIONS.some((ext) => lower.endsWith(ext));
  }

  function handleFileChange(event) {
    const chosenFile = event.target.files?.[0];
    setError("");
    setUploadedImage(null);
    setStatusMessage("");
    setPreviewFailed(false);

    if (!chosenFile) {
      setFile(null);
      setLocalPreview("");
      return;
    }

    if (chosenFile.size === 0) {
      setError("The selected file is empty.");
      event.target.value = "";
      setFile(null);
      setLocalPreview("");
      return;
    }

   if (chosenFile.size > MAX_FILE_SIZE) {
      setError("Image must be 3 MB or smaller.");
      event.target.value = "";
      setFile(null);
      setLocalPreview("");
      return;
    }

    const isImageMime = chosenFile.type.startsWith("image/");
    if (chosenFile.type && !isImageMime && !hasAllowedExtension(chosenFile.name)) {
      setError("Please choose a valid image file (JPG, PNG, WebP, GIF, TIFF, AVIF, or SVG).");
      event.target.value = "";
      setFile(null);
      setLocalPreview("");
      return;
    }

    setFile(chosenFile);
    setLocalPreview(URL.createObjectURL(chosenFile));
  }

  async function handleUpload() {
    if (!file) {
      setError("Please choose an image first.");
      return;
    }

    setLoading(true);
    setError("");
    setStatusMessage("");

    const formData = new FormData();
    formData.append("image", file);

    try {
      const response = await fetch(`${API_BASE_URL}/api/images/upload`, {
        method: "POST",
        body: formData
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.message || "Upload failed.");
      }

    setUploadedImage(data.image);
      setStatusMessage(data.message || "Processed image successfully.");
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
      await loadImages(1); // Jump to page 1 so the newest upload is visible immediately
    } catch (uploadError) {
      setError(uploadError.message || "Something went wrong.");
    } finally {
      setLoading(false);
    }
  }

  function handleDownload(imageId) {
    if (!imageId) return;
    const link = document.createElement("a");
    link.href = `${API_BASE_URL}/api/images/${imageId}/download`;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  async function handleDelete(imageId) {
    const confirmed = window.confirm("Are you sure you want to delete this image?");
    if (!confirmed) return;

    setDeletingId(imageId);
    setGalleryError("");

    try {
      const response = await fetch(`${API_BASE_URL}/api/images/${imageId}`, {
        method: "DELETE"
      });
      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.message || "Could not delete image.");
      }

     // If the deleted image is currently shown in the upload result card, clear it
      if (uploadedImage?._id === imageId) {
        setUploadedImage(null);
        setStatusMessage("");
      }

      if (viewedImage?._id === imageId) {
        setViewedImage(null);
      }

      // If we deleted the last item on a page > 1, step back one page
      const nextPage = images.length === 1 && page > 1 ? page - 1 : page;
      await loadImages(nextPage);
    } catch (deleteError) {
      setGalleryError(deleteError.message || "Could not delete image.");
    } finally {
      setDeletingId(null);
    }
  }

  function formatKB(bytes) {
    if (typeof bytes !== "number") return "—";
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  function formatSavings(originalBytes, finalBytes, wasOptimized) {
    if (!originalBytes || typeof finalBytes !== "number") return "—";
    if (wasOptimized === false) {
      return "0% saved (original kept — WebP was not smaller)";
    }
    const percent = ((originalBytes - finalBytes) / originalBytes) * 100;
    if (percent >= 0) {
      return `${percent.toFixed(1)}% saved`;
    }
    return `0% saved (WebP is ${Math.abs(percent).toFixed(1)}% larger)`;
  }

  return (
    <main className="page">
    <section className="panel">
        <h1>Automatic WebP conversion</h1>

        <div className={uploadedImage ? "upload-split has-result" : "upload-split"}>
         <div className="upload-left">
            <span className="field-label">Choose an image (max 3 MB)</span>

            <input
              ref={fileInputRef}
              id="image"
              type="file"
              className="file-input-hidden"
              accept=".jpg,.jpeg,.png,.webp,.gif,.tif,.tiff,.avif,.svg,.heic,.heif,image/*"
              onChange={handleFileChange}
            />

            <label htmlFor="image" className="file-picker">
              <span className="file-picker-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="17 8 12 3 7 8" />
                  <line x1="12" y1="3" x2="12" y2="15" />
                </svg>
              </span>
              <span className="file-picker-info">
                <span className="file-picker-title">
                  {file ? file.name : "Select an image file"}
                </span>
                <span className="file-picker-sub">
                  {file ? `${formatKB(file.size)} · Click to change` : "JPG, PNG, WebP, GIF, AVIF, SVG"}
                </span>
              </span>
              <span className="file-picker-btn">
                {file ? "Change" : "Browse"}
              </span>
            </label>

            {localPreview && (
              <div className="preview">
                <h2>Selected image</h2>
                {previewFailed ? (
                  <p className="preview-note">
                    Your browser cannot preview this format locally, but you can still click{" "}
                    <strong>Upload &amp; optimize</strong> to process it on the backend.
                  </p>
                ) : (
                  <img
                    src={localPreview}
                    alt="Selected image preview"
                    onError={() => setPreviewFailed(true)}
                  />
                )}
                <p>{file?.name} · {file ? formatKB(file.size) : ""}</p>
              </div>
            )}

            {file && !uploadedImage && (
              <button onClick={handleUpload} disabled={loading}>
                {loading ? "Processing..." : "Upload & optimize"}
              </button>
            )}

            {error && <p className="error" role="alert">{error}</p>}
          </div>

          {uploadedImage && (
            <div className="result upload-right">
              <div className="result-header">
                <h2>{statusMessage || "Processed successfully"}</h2>
                <button
                  type="button"
                  className="icon-btn icon-download"
                  title="Download WebP"
                  aria-label="Download converted WebP"
                  onClick={() => handleDownload(uploadedImage._id)}
                >
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="7 10 12 15 17 10" />
                    <line x1="12" y1="15" x2="12" y2="3" />
                  </svg>
                </button>
              </div>

              <img
                src={`${API_BASE_URL}${uploadedImage.imageUrl}`}
                alt={uploadedImage.wasOptimized ? "Converted WebP" : "Saved original image"}
              />

              <dl>
                <div>
                  <dt>Status</dt>
                  <dd>
                    {uploadedImage.wasOptimized
                      ? "Converted to WebP"
                      : "Smart Skip (Original kept)"}
                  </dd>
                </div>
                <div>
                  <dt>Original file</dt>
                  <dd>{uploadedImage.originalFileName || file?.name || "—"}</dd>
                </div>
                <div>
                  <dt>Original format</dt>
                  <dd>{uploadedImage.originalFormat || "—"}</dd>
                </div>
                <div>
                  <dt>Saved format</dt>
                  <dd>
                    {uploadedImage.isAnimated
                      ? `${uploadedImage.format} (animated)`
                      : uploadedImage.format}
                  </dd>
                </div>
                <div>
                  <dt>Dimensions</dt>
                  <dd>{uploadedImage.width} × {uploadedImage.height} px</dd>
                </div>
                <div>
                  <dt>Original size</dt>
                  <dd>{formatKB(uploadedImage.originalSize)}</dd>
                </div>
                <div>
                  <dt>Final saved size</dt>
                  <dd>{formatKB(uploadedImage.finalSize ?? uploadedImage.convertedSize)}</dd>
                </div>
                <div>
                  <dt>Storage saved</dt>
                  <dd>
                    {formatSavings(
                      uploadedImage.originalSize,
                      uploadedImage.finalSize ?? uploadedImage.convertedSize,
                      uploadedImage.wasOptimized
                    )}
                  </dd>
                </div>
              </dl>
            </div>
          )}
        </div>
      </section>
<section className="panel">
        <div className="gallery-header">
          <h2>Recently uploaded images</h2>
          {pagination.totalImages > 0 && (
            <span className="muted">Total: {pagination.totalImages}</span>
          )}
        </div>

        {galleryError && <p className="error" role="alert">{galleryError}</p>}

        {images.length === 0 ? (
          <p className="muted">No images uploaded yet.</p>
        ) : (
          <>
            <div className="gallery gallery-5">
              {images.map((image) => (
                <figure key={image._id} className="gallery-card">
                  <div className="gallery-thumb">
                    <img
                      src={`${API_BASE_URL}${image.imageUrl}`}
                      alt={image.originalFileName || "Saved upload"}
                    />
                    <div className="thumb-overlay">
                      <button
                        type="button"
                        className="icon-btn icon-download"
                        title="Download WebP"
                        aria-label={`Download ${image.originalFileName || "image"}`}
                        onClick={() => handleDownload(image._id)}
                      >
                        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                          <polyline points="7 10 12 15 17 10" />
                          <line x1="12" y1="15" x2="12" y2="3" />
                        </svg>
                      </button>

                    <button
                        type="button"
                        className="icon-btn icon-delete"
                        title={deletingId === image._id ? "Deleting..." : "Delete image"}
                        aria-label={`Delete ${image.originalFileName || "image"}`}
                        disabled={deletingId === image._id}
                        onClick={() => handleDelete(image._id)}
                      >
                        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <polyline points="3 6 5 6 21 6" />
                          <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                          <path d="M10 11v6" />
                          <path d="M14 11v6" />
                          <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
                        </svg>
                      </button>

                      <button
                        type="button"
                        className="icon-btn icon-view"
                        title="View conversion info"
                        aria-label={`View info for ${image.originalFileName || "image"}`}
                        onClick={() => setViewedImage(image)}
                      >
                        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                          <circle cx="12" cy="12" r="3" />
                        </svg>
                      </button>
                    </div>
                  </div>

                  <figcaption>
                    {image.originalFileName || image.fileName}
                    {image.originalFormat
                      ? image.wasOptimized === false
                        ? ` (${image.originalFormat} · kept original)`
                        : ` (${image.originalFormat} → ${image.format || "webp"})`
                      : ""}
                  </figcaption>
                </figure>
              ))}
            </div>

            {pagination.totalPages > 1 && (
              <nav className="pagination pagination-right" aria-label="Uploaded images pagination">
                <button
                  type="button"
                  className="page-btn"
                  disabled={!pagination.hasPrevPage}
                  onClick={() => loadImages(page - 1)}
                >
                  Prev
                </button>

                {getPageNumbers(pagination.page, pagination.totalPages).map((item, idx) =>
                  item === "..." ? (
                    <span key={`ellipsis-${idx}`} className="page-ellipsis">
                      ...
                    </span>
                  ) : (
                    <button
                      key={item}
                      type="button"
                      className={`page-btn ${pagination.page === item ? "active" : ""}`}
                      onClick={() => loadImages(item)}
                    >
                      {item}
                    </button>
                  )
                )}

                <button
                  type="button"
                  className="page-btn"
                  disabled={!pagination.hasNextPage}
                  onClick={() => loadImages(page + 1)}
                >
                  Next
                </button>
              </nav>
            )}
        </>
        )}
      </section>

      {viewedImage && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="modal-image-title"
          onClick={() => setViewedImage(null)}
        >
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2 id="modal-image-title">Converted Image Details</h2>
              <div className="modal-actions">
                <button
                  type="button"
                  className="icon-btn icon-download"
                  title="Download WebP"
                  aria-label="Download image"
                  onClick={() => handleDownload(viewedImage._id)}
                >
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="7 10 12 15 17 10" />
                    <line x1="12" y1="15" x2="12" y2="3" />
                  </svg>
                </button>
                <button
                  type="button"
                  className="icon-btn icon-close"
                  title="Close"
                  aria-label="Close details"
                  onClick={() => setViewedImage(null)}
                >
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="18" y1="6" x2="6" y2="18" />
                    <line x1="6" y1="6" x2="18" y2="18" />
                  </svg>
                </button>
              </div>
            </div>

            <img
              className="modal-image"
              src={`${API_BASE_URL}${viewedImage.imageUrl}`}
              alt={viewedImage.originalFileName || "Converted image"}
            />

            <dl>
              <div>
                <dt>Status</dt>
                <dd>
                  {viewedImage.wasOptimized
                    ? "Converted to WebP"
                    : "Smart Skip (Original kept)"}
                </dd>
              </div>
              <div>
                <dt>Original file</dt>
                <dd>{viewedImage.originalFileName || viewedImage.fileName || "—"}</dd>
              </div>
              <div>
                <dt>Original format</dt>
                <dd>{viewedImage.originalFormat || "—"}</dd>
              </div>
              <div>
                <dt>Saved format</dt>
                <dd>
                  {viewedImage.isAnimated
                    ? `${viewedImage.format} (animated)`
                    : viewedImage.format || "—"}
                </dd>
              </div>
              <div>
                <dt>Dimensions</dt>
                <dd>
                  {viewedImage.width && viewedImage.height
                    ? `${viewedImage.width} × ${viewedImage.height} px`
                    : "—"}
                </dd>
              </div>
              <div>
                <dt>Original size</dt>
                <dd>{formatKB(viewedImage.originalSize)}</dd>
              </div>
              <div>
                <dt>Final saved size</dt>
                <dd>{formatKB(viewedImage.finalSize ?? viewedImage.convertedSize)}</dd>
              </div>
              <div>
                <dt>Storage saved</dt>
                <dd>
                  {formatSavings(
                    viewedImage.originalSize,
                    viewedImage.finalSize ?? viewedImage.convertedSize,
                    viewedImage.wasOptimized
                  )}
                </dd>
              </div>
              {viewedImage.createdAt && (
                <div>
                  <dt>Uploaded on</dt>
                  <dd>{new Date(viewedImage.createdAt).toLocaleString()}</dd>
                </div>
              )}
            </dl>
          </div>
        </div>
      )}
    </main>
  );
}