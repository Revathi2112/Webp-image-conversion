import { useEffect, useRef, useState } from "react";

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || "http://localhost:5000";
const ALLOWED_EXTENSIONS = [
  ".jpg", ".jpeg", ".jfif", ".png", ".webp", ".gif", ".tif", ".tiff", ".avif", ".svg", ".heic", ".heif"
];

const IMAGES_PER_PAGE = 5;
const MAX_BATCH_FILES = 20;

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
  // Single-image state
  const [file, setFile] = useState(null);
  const [localPreview, setLocalPreview] = useState("");
  const [previewFailed, setPreviewFailed] = useState(false);
  const [uploadedImage, setUploadedImage] = useState(null);
  const [statusMessage, setStatusMessage] = useState("");

  // Multi-image batch state
  const [batchItems, setBatchItems] = useState([]);
  const [zipLoading, setZipLoading] = useState(false);

  // Shared UI & gallery state
  const [isDragging, setIsDragging] = useState(false);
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
  const [deletingAll, setDeletingAll] = useState(false);
  const [error, setError] = useState("");
  const [galleryError, setGalleryError] = useState("");
  const [viewedImage, setViewedImage] = useState(null);

  const fileInputRef = useRef(null);
  const addMoreInputRef = useRef(null);
  const batchPreviewsRef = useRef([]);

  useEffect(() => {
    return () => {
      if (localPreview) URL.revokeObjectURL(localPreview);
    };
  }, [localPreview]);

  useEffect(() => {
    return () => {
      batchPreviewsRef.current.forEach((url) => URL.revokeObjectURL(url));
    };
  }, []);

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

  function validateFileChoice(chosenFile) {
    if (!chosenFile) return "No file selected.";
    if (chosenFile.size === 0) return "The selected file is empty.";

    const isImageMime = chosenFile.type.startsWith("image/");
    if (chosenFile.type && !isImageMime && !hasAllowedExtension(chosenFile.name)) {
      return "Unsupported format. Use JPG, PNG, WebP, GIF, TIFF, AVIF, or SVG.";
    }
    return null;
  }

  function clearBatchPreviews() {
    batchPreviewsRef.current.forEach((url) => URL.revokeObjectURL(url));
    batchPreviewsRef.current = [];
  }

  function handleSelectedFiles(fileList, inputElement = null) {
    const chosenFiles = Array.from(fileList || []);
    setError("");
    setUploadedImage(null);
    setStatusMessage("");
    setPreviewFailed(false);

    if (chosenFiles.length === 0) {
      clearBatchPreviews();
      setBatchItems([]);
      setFile(null);
      setLocalPreview("");
      return;
    }

    // Single-file mode (preserves side-by-side studio comparison)
    if (chosenFiles.length === 1) {
      clearBatchPreviews();
      setBatchItems([]);

      const singleFile = chosenFiles[0];
      const validationError = validateFileChoice(singleFile);
      if (validationError) {
        setError(validationError);
        if (inputElement) inputElement.value = "";
        setFile(null);
        setLocalPreview("");
        return;
      }

      setFile(singleFile);
      setLocalPreview(URL.createObjectURL(singleFile));
      return;
    }

    // Multi-file batch mode
    setFile(null);
    setLocalPreview("");
    clearBatchPreviews();

    let filesToQueue = chosenFiles;
    if (chosenFiles.length > MAX_BATCH_FILES) {
      setError(`You can convert up to ${MAX_BATCH_FILES} images per batch. The first ${MAX_BATCH_FILES} were added.`);
      filesToQueue = chosenFiles.slice(0, MAX_BATCH_FILES);
    }

    const newBatch = filesToQueue.map((itemFile, idx) => {
      const validationError = validateFileChoice(itemFile);
      const previewUrl = validationError ? "" : URL.createObjectURL(itemFile);
      if (previewUrl) batchPreviewsRef.current.push(previewUrl);

     return {
        id: `${Date.now()}-${idx}-${itemFile.name}`,
        file: itemFile,
        previewUrl,
        previewFailed: false,
        status: validationError ? "error" : "pending", // pending | uploading | done | error
        progress: validationError ? 100 : 0,
        error: validationError || "",
        result: null
      };
    });

    setBatchItems(newBatch);
  }

  // Append files to existing batch (instead of replacing)
  function handleAddMoreFiles(fileList, inputElement = null) {
    const chosenFiles = Array.from(fileList || []);
    if (chosenFiles.length === 0) return;

    setError("");

    // If no batch exists and a single file is added, use single-file mode
    if (batchItems.length === 0 && chosenFiles.length === 1) {
      handleSelectedFiles(fileList, inputElement);
      return;
    }

    // If adding a single file while a single-file preview exists, convert to batch
    if (batchItems.length === 0 && file && chosenFiles.length === 1) {
      const validationError = validateFileChoice(file);
      const existingPreview = URL.createObjectURL(file);
      batchPreviewsRef.current.push(existingPreview);

      const existingItem = {
        id: `${Date.now()}-existing-${file.name}`,
        file,
        previewUrl: validationError ? "" : existingPreview,
        previewFailed: false,
        status: validationError ? "error" : "pending",
        error: validationError || "",
        result: null
      };

      const newItems = chosenFiles.map((itemFile, idx) => {
        const err = validateFileChoice(itemFile);
        const previewUrl = err ? "" : URL.createObjectURL(itemFile);
        if (previewUrl) batchPreviewsRef.current.push(previewUrl);
        return {
          id: `${Date.now()}-add-${idx}-${itemFile.name}`,
          file: itemFile,
          previewUrl,
          previewFailed: false,
          status: err ? "error" : "pending",
          error: err || "",
          result: null
        };
      });

      setFile(null);
      setLocalPreview("");
      setBatchItems([existingItem, ...newItems]);
      if (inputElement) inputElement.value = "";
      return;
    }

    // Append to existing batch
    const remainingSlots = MAX_BATCH_FILES - batchItems.length;
    if (remainingSlots <= 0) {
      setError(`Batch is full (${MAX_BATCH_FILES} images max). Remove some images to add more.`);
      if (inputElement) inputElement.value = "";
      return;
    }

    let filesToAdd = chosenFiles;
    if (chosenFiles.length > remainingSlots) {
      setError(`Only ${remainingSlots} more image(s) can be added (max ${MAX_BATCH_FILES} per batch).`);
      filesToAdd = chosenFiles.slice(0, remainingSlots);
    }

    const appendedItems = filesToAdd.map((itemFile, idx) => {
      const validationError = validateFileChoice(itemFile);
      const previewUrl = validationError ? "" : URL.createObjectURL(itemFile);
      if (previewUrl) batchPreviewsRef.current.push(previewUrl);

      return {
        id: `${Date.now()}-add-${idx}-${itemFile.name}`,
        file: itemFile,
        previewUrl,
        previewFailed: false,
        status: validationError ? "error" : "pending",
        error: validationError || "",
        result: null
      };
    });

    setBatchItems((prev) => [...prev, ...appendedItems]);
    if (inputElement) inputElement.value = "";
  }

  function handleFileChange(event) {
    handleSelectedFiles(event.target.files, event.target);
  }

  function handleAddMoreChange(event) {
    handleAddMoreFiles(event.target.files, event.target);
  }

  function handleDragOver(event) {
    event.preventDefault();
    setIsDragging(true);
  }

  function handleDragLeave(event) {
    event.preventDefault();
    setIsDragging(false);
  }

  function handleDrop(event) {
    event.preventDefault();
    setIsDragging(false);
    if (event.dataTransfer?.files?.length) {
      handleSelectedFiles(event.dataTransfer.files, fileInputRef.current);
    }
  }

  useEffect(() => {
    function handlePaste(event) {
      if (viewedImage) return;
      if (event.clipboardData?.files?.length) {
        handleSelectedFiles(event.clipboardData.files, fileInputRef.current);
      }
    }
    window.addEventListener("paste", handlePaste);
    return () => window.removeEventListener("paste", handlePaste);
  }, [viewedImage]);

 async function uploadFileRequest(targetFile, onProgress) {
    const attemptUpload = () =>
      new Promise((resolve, reject) => {
        const formData = new FormData();
        formData.append("image", targetFile);

        const xhr = new XMLHttpRequest();
        xhr.open("POST", `${API_BASE_URL}/api/images/upload`);

        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable && onProgress) {
            // 0% -> 80% = file upload to server
            const percent = Math.max(5, Math.min(80, Math.round((event.loaded / event.total) * 80)));
            onProgress(percent);
          }
        };

        xhr.upload.onload = () => {
          // 88% = upload done, backend Sharp is converting to WebP
          onProgress?.(88);
        };

        xhr.onload = () => {
          let data = {};
          try {
            data = JSON.parse(xhr.responseText || "{}");
          } catch {
            data = {};
          }

          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(data);
          } else {
            reject(new Error(data.message || "Conversion failed."));
          }
        };

        xhr.onerror = () => {
          reject(new TypeError("Failed to fetch"));
        };

        xhr.send(formData);
      });

    try {
      return await attemptUpload();
    } catch (err) {
      // Auto-wake & retry once if Render free tier was asleep or briefly rebooting
      if (err instanceof TypeError || (err.message || "").toLowerCase().includes("failed to fetch")) {
        onProgress?.(10);
        await fetch(`${API_BASE_URL}/api/health`).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 3000));
        try {
          return await attemptUpload();
        } catch {
          throw new Error("Server was waking up or busy—please click Retry.");
        }
      }
      throw err;
    }
  }

  async function handleUpload() {
    if (!file) {
      setError("Please choose an image first.");
      return;
    }

    setLoading(true);
    setError("");
    setStatusMessage("");

    try {
      const data = await uploadFileRequest(file);
      setUploadedImage(data.image);
      setStatusMessage(data.message || "Processed image successfully.");
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
      await loadImages(1);
    } catch (uploadError) {
      setError(uploadError.message || "Something went wrong.");
    } finally {
      setLoading(false);
    }
  }

  async function runBatchQueue(itemsToProcess) {
    if (itemsToProcess.length === 0) return;

    setLoading(true);
    setError("");

    for (const item of itemsToProcess) {
      setBatchItems((prev) =>
        prev.map((entry) =>
          entry.id === item.id ? { ...entry, status: "uploading", progress: 5, error: "" } : entry
        )
      );

      try {
        const data = await uploadFileRequest(item.file, (percent) => {
          setBatchItems((prev) =>
            prev.map((entry) =>
              entry.id === item.id ? { ...entry, progress: percent } : entry
            )
          );
        });

        setBatchItems((prev) =>
          prev.map((entry) =>
            entry.id === item.id
              ? { ...entry, status: "done", progress: 100, result: data.image }
              : entry
          )
        );
      } catch (uploadError) {
        setBatchItems((prev) =>
          prev.map((entry) =>
            entry.id === item.id
              ? { ...entry, status: "error", progress: 100, error: uploadError.message || "Failed." }
              : entry
          )
        );
      }

      // Give Render 512MB free server 1s between images to free memory before the next image
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
    if (addMoreInputRef.current) {
      addMoreInputRef.current.value = "";
    }

    setLoading(false);
    await loadImages(1);
  }

  async function handleBatchUpload() {
    const pendingItems = batchItems.filter((item) => item.status === "pending");
    await runBatchQueue(pendingItems);
  }

  async function handleRetryFailed() {
    const failedItems = batchItems.filter((item) => item.status === "error");
    await runBatchQueue(failedItems);
  }
  function handleDownload(imageId) {
    if (!imageId) return;
    const link = document.createElement("a");
    link.href = `${API_BASE_URL}/api/images/${imageId}/download`;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  async function handleDownloadAllZip() {
    const doneIds = batchItems
      .filter((item) => item.status === "done" && item.result?._id)
      .map((item) => item.result._id);

    if (doneIds.length === 0) return;

    setZipLoading(true);
    setError("");

    try {
      const response = await fetch(`${API_BASE_URL}/api/images/download-zip`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: doneIds })
      });

      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.message || "Could not generate ZIP download.");
      }

      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "converted-webp-images.zip";
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (zipError) {
      setError(zipError.message || "Could not download ZIP.");
    } finally {
      setZipLoading(false);
    }
  }

  function handleClearBatch() {
    clearBatchPreviews();
    setBatchItems([]);
    setError("");
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
    if (addMoreInputRef.current) {
      addMoreInputRef.current.value = "";
    }
  }

  // Delete All — clears batch AND deletes already-uploaded images from the server
  async function handleDeleteAll() {
    const doneItems = batchItems.filter((item) => item.status === "done" && item.result?._id);

    if (batchItems.length === 0) return;

    const confirmed = window.confirm(
      doneItems.length > 0
        ? `Delete all ${batchItems.length} images from the list AND remove the ${doneItems.length} already-uploaded image(s) from the server?`
        : `Remove all ${batchItems.length} images from the list?`
    );
    if (!confirmed) return;

    setLoading(true);
    setError("");

    // Delete uploaded images from server
    for (const item of doneItems) {
      try {
        await fetch(`${API_BASE_URL}/api/images/${item.result._id}`, {
          method: "DELETE"
        });
      } catch {
        // Ignore individual delete failures; we still clear the local list
      }
    }

    clearBatchPreviews();
    setBatchItems([]);
    setFile(null);
    setLocalPreview("");
    setUploadedImage(null);
    setStatusMessage("");

    if (fileInputRef.current) fileInputRef.current.value = "";
    if (addMoreInputRef.current) addMoreInputRef.current.value = "";

    setLoading(false);
    await loadImages(1);
  }

  function handleRemoveBatchItem(itemId) {
    setBatchItems((prev) => {
      const target = prev.find((entry) => entry.id === itemId);
      if (target?.previewUrl) {
        URL.revokeObjectURL(target.previewUrl);
        batchPreviewsRef.current = batchPreviewsRef.current.filter(
          (url) => url !== target.previewUrl
        );
      }
      return prev.filter((entry) => entry.id !== itemId);
    });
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

      if (uploadedImage?._id === imageId) {
        setUploadedImage(null);
        setStatusMessage("");
      }

      if (viewedImage?._id === imageId) {
        setViewedImage(null);
      }

      setBatchItems((prev) => prev.filter((item) => item.result?._id !== imageId));

      const nextPage = images.length === 1 && page > 1 ? page - 1 : page;
      await loadImages(nextPage);
    } catch (deleteError) {
      setGalleryError(deleteError.message || "Could not delete image.");
    } finally {
      setDeletingId(null);
    }
  }

  // Delete All from GALLERY (Recently uploaded images)
  async function handleDeleteAllGallery() {
    if (pagination.totalImages === 0) return;

    const confirmed = window.confirm(
      `Delete ALL ${pagination.totalImages} uploaded image(s) from the gallery? This cannot be undone.`
    );
    if (!confirmed) return;

    setDeletingAll(true);
    setGalleryError("");

    try {
      const response = await fetch(`${API_BASE_URL}/api/images`, {
        method: "DELETE"
      });
      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.message || "Could not delete all images.");
      }

      setUploadedImage(null);
      setStatusMessage("");
      setViewedImage(null);
      setBatchItems((prev) => prev.filter((item) => !item.result));

      await loadImages(1);
    } catch (deleteError) {
      setGalleryError(deleteError.message || "Could not delete all images.");
    } finally {
      setDeletingAll(false);
    }
  }

  function getConvertedFileName(image) {
    const rawName = image?.originalFileName || image?.fileName || "converted-image";
    const lastDot = rawName.lastIndexOf(".");
    const baseName = lastDot > 0 ? rawName.slice(0, lastDot) : rawName;
    return `${baseName}.${image?.format || "webp"}`;
  }

  function formatSize(bytes) {
    if (typeof bytes !== "number") return "—";
    if (bytes >= 1024 * 1024) {
      return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    }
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

  function getSavingsBadge(originalBytes, finalBytes, wasOptimized) {
    if (!originalBytes || typeof finalBytes !== "number") return null;
    if (wasOptimized === false) return "Optimal · Kept original";
    const percent = ((originalBytes - finalBytes) / originalBytes) * 100;
    if (percent > 0) return `↓ ${percent.toFixed(1)}% smaller`;
    return "Converted to WebP";
  }

  function getShortSavingsTag(originalBytes, finalBytes, wasOptimized) {
    if (!originalBytes || typeof finalBytes !== "number") return null;
    if (wasOptimized === false) return "Optimal";
    const percent = ((originalBytes - finalBytes) / originalBytes) * 100;
    if (percent > 0) return `-${percent.toFixed(0)}%`;
    return "WebP";
  }

  const batchPendingCount = batchItems.filter((item) => item.status === "pending").length;
  const batchErrorCount = batchItems.filter((item) => item.status === "error").length;
  const batchDoneItems = batchItems.filter((item) => item.status === "done" && item.result);
  const batchTotalOriginal = batchDoneItems.reduce(
    (sum, item) => sum + (item.result.originalSize || 0),
    0
  );
  const batchTotalFinal = batchDoneItems.reduce(
    (sum, item) => sum + (item.result.finalSize ?? item.result.convertedSize ?? 0),
    0
  );

  return (
    <div className="app-shell">
      <main className="page">
        <section className="panel converter-panel">
          <header className="panel-top">
            <div className="brand-title">
              <span className="brand-logo" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="3" width="18" height="18" rx="4" />
                  <circle cx="8.5" cy="8.5" r="1.5" />
                  <path d="M21 15l-5-5L5 21" />
                </svg>
              </span>
              <div>
                <h1>Automatic WebP conversion</h1>
                <p className="subtitle">Fast, high-efficiency WebP optimization for single or multiple images</p>
              </div>
            </div>
            <div className="format-chips" aria-label="Supported formats">
              <span>JPG</span>
              <span>PNG</span>
              <span>GIF</span>
              <span>AVIF</span>
              <span>SVG</span>
            </div>
          </header>

          {/* Full-width Dropzone Bar (supports multiple files) */}
          <input
            ref={fileInputRef}
            id="image"
            type="file"
            multiple
            className="file-input-hidden"
            accept=".jpg,.jpeg,.jfif,.png,.webp,.gif,.tif,.tiff,.avif,.svg,.heic,.heif,image/*"
            onChange={handleFileChange}
          />

          <label
            htmlFor="image"
            className={`dropzone ${isDragging ? "is-dragging" : ""} ${file || batchItems.length > 0 ? "has-file" : ""}`}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            <span className="dropzone-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="17 8 12 3 7 8" />
                <line x1="12" y1="3" x2="12" y2="15" />
              </svg>
            </span>
            <span className="dropzone-text">
              <span className="dropzone-title">
                {batchItems.length > 0
                  ? `${batchItems.length} images selected`
                  : file
                    ? file.name
                    : "Drop one or multiple images here, or browse"}
              </span>
              <span className="dropzone-sub">
                {batchItems.length > 0
                  ? "Click or drop to select a different batch"
                  : file
                    ? `${formatSize(file.size)} · Click, drop, or press Ctrl+V to replace`
                    : " Supports JPG, PNG, WebP, GIF, TIFF, AVIF, SVG · Max 10 MB per file (GIF/AVIF 5 MB, SVG 2 MB) · Up to 20 images" }
              </span>
            </span>
            <span className="dropzone-cta">
              {file || batchItems.length > 0 ? "Change files" : "Browse"}
            </span>
          </label>

          {error && <p className="error" role="alert">{error}</p>}

          {/* Single-Image Before & After Comparison */}
          {batchItems.length === 0 && (localPreview || uploadedImage) && (
            <div className={uploadedImage ? "upload-split has-result" : "upload-split"}>
              {localPreview && (
                <div className="compare-card preview-card">
                  <div className="compare-header">
                    <div className="compare-title-group">
                      <span className="card-badge original-badge">Original</span>
                      <span className="file-meta" title={file?.name}>
                        {file?.name}
                      </span>
                    </div>
                    <span className="size-tag">{file ? formatSize(file.size) : ""}</span>
                  </div>

                  {previewFailed ? (
                    <p className="preview-note">
                      Your browser cannot preview this format locally, but you can still click{" "}
                      <strong>Upload &amp; optimize</strong> to process it on the backend.
                    </p>
                  ) : (
                    <div className="studio-frame">
                      <img
                        src={localPreview}
                        alt="Selected image preview"
                        onError={() => setPreviewFailed(true)}
                      />
                    </div>
                  )}

                  {file && !uploadedImage && (
                    <div className="upload-action-row">
                      <button
                        type="button"
                        className="btn-primary"
                        onClick={handleUpload}
                        disabled={loading}
                      >
                        {loading ? (
                          <>
                            <span className="spinner" aria-hidden="true" />
                            Optimizing to WebP...
                          </>
                        ) : (
                          <>
                            Upload &amp; optimize
                            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                              <line x1="5" y1="12" x2="19" y2="12" />
                              <polyline points="12 5 19 12 12 19" />
                            </svg>
                          </>
                        )}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {uploadedImage && (
                <div className="compare-card result">
                  <div className="compare-header">
                    <div className="result-title-group">
                      <span className="result-check" aria-hidden="true">
                        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                      </span>
                      <h2>{statusMessage || "Processed successfully"}</h2>
                    </div>

                    <div className="result-header-actions">
                      <button
                        type="button"
                        className="icon-btn icon-view"
                        title="View conversion info"
                        aria-label="View converted image details"
                        onClick={() => setViewedImage(uploadedImage)}
                      >
                        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                          <circle cx="12" cy="12" r="3" />
                        </svg>
                      </button>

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
                  </div>

                  <div className="savings-banner">
                    <div className="size-compare">
                      <span>{formatSize(uploadedImage.originalSize)}</span>
                      <span className="arrow" aria-hidden="true">→</span>
                      <strong>{formatSize(uploadedImage.finalSize ?? uploadedImage.convertedSize)}</strong>
                    </div>
                    <span className="savings-pill">
                      {getSavingsBadge(
                        uploadedImage.originalSize,
                        uploadedImage.finalSize ?? uploadedImage.convertedSize,
                        uploadedImage.wasOptimized
                      )}
                    </span>
                  </div>

                  <div className="studio-frame">
                    <img
                      src={`${API_BASE_URL}${uploadedImage.imageUrl}`}
                      alt={uploadedImage.wasOptimized ? "Converted WebP" : "Saved original image"}
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Multi-Image Batch Queue (TinyPNG / ILoveIMG Style) */}
          {batchItems.length > 0 && (
            <div className="batch-section">
              <div className="batch-toolbar">
                <div className="batch-summary">
                  <strong>
                    {batchDoneItems.length > 0
                      ? `${batchDoneItems.length} of ${batchItems.length} converted`
                      : `${batchItems.length} images ready`}
                  </strong>
                  {batchDoneItems.length > 0 && batchTotalOriginal > 0 && (
                    <span className="savings-pill">
                      {formatSize(batchTotalOriginal)} → {formatSize(batchTotalFinal)} (
                      {getSavingsBadge(batchTotalOriginal, batchTotalFinal, true)})
                    </span>
                  )}
                </div>

                <div className="batch-toolbar-actions">
                  {/* Add more button (single/multiple file picker) */}
                  <input
                    ref={addMoreInputRef}
                    id="add-more-images"
                    type="file"
                    multiple
                    className="file-input-hidden"
                    accept=".jpg,.jpeg,.jfif,.png,.webp,.gif,.tif,.tiff,.avif,.svg,.heic,.heif,image/*"
                    onChange={handleAddMoreChange}
                  />
                  <label
                    htmlFor="add-more-images"
                    className="btn-ghost"
                    style={{ cursor: loading ? "not-allowed" : "pointer", opacity: loading ? 0.6 : 1 }}
                  >
                    + Add more
                  </label>

                 {batchPendingCount > 0 && (
                    <button
                      type="button"
                      className="btn-primary btn-compact"
                      onClick={handleBatchUpload}
                      disabled={loading}
                    >
                      {loading ? (
                        <>
                          <span className="spinner" aria-hidden="true" />
                          Converting...
                        </>
                      ) : (
                        <>Convert all ({batchPendingCount})</>
                      )}
                    </button>
                  )}

                  {batchErrorCount > 0 && !loading && (
                    <button
                      type="button"
                      className="btn-ghost"
                      style={{ color: "#b91c1c", borderColor: "#fecaca" }}
                      onClick={handleRetryFailed}
                    >
                      Retry failed ({batchErrorCount})
                    </button>
                  
                  )}

                  {batchDoneItems.length > 0 && (
                    <button
                      type="button"
                      className="btn-zip"
                      onClick={handleDownloadAllZip}
                      disabled={zipLoading || loading}
                    >
                      {zipLoading ? (
                        <>
                          <span className="spinner" aria-hidden="true" />
                          Zipping...
                        </>
                      ) : (
                        <>
                          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                            <polyline points="7 10 12 15 17 10" />
                            <line x1="12" y1="15" x2="12" y2="3" />
                          </svg>
                          Download all (.zip)
                        </>
                      )}
                    </button>
                  )}

                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={handleClearBatch}
                    disabled={loading}
                  >
                    Clear
                  </button>
                </div>
              </div>

              <div className="batch-list">
                {batchItems.map((item) => {
                  const resImg = item.result;
                  const finalBytes = resImg ? (resImg.finalSize ?? resImg.convertedSize) : null;

                  return (
                    <div key={item.id} className={`batch-row status-${item.status}`}>
                      <div className="batch-thumb">
                        {resImg ? (
                          <img
                            src={`${API_BASE_URL}${resImg.imageUrl}`}
                            alt={getConvertedFileName(resImg)}
                          />
                        ) : item.previewUrl && !item.previewFailed ? (
                          <img
                            src={item.previewUrl}
                            alt={item.file.name}
                            onError={() =>
                              setBatchItems((prev) =>
                                prev.map((entry) =>
                                  entry.id === item.id ? { ...entry, previewFailed: true } : entry
                                )
                              )
                            }
                          />
                        ) : (
                          <span className="batch-thumb-placeholder">IMG</span>
                        )}
                      </div>

                      <div className="batch-info">
                        <span className="batch-name" title={resImg ? getConvertedFileName(resImg) : item.file.name}>
                          {resImg ? getConvertedFileName(resImg) : item.file.name}
                        </span>
                        <span className="batch-meta">
                          {item.status === "pending" && `${formatSize(item.file.size)} · Waiting to convert`}
                          {item.status === "uploading" && `${formatSize(item.file.size)} · Converting to WebP...`}
                          {item.status === "done" && resImg && (
                            <>
                              {formatSize(resImg.originalSize)} → <strong>{formatSize(finalBytes)}</strong>
                              {" · "}
                              <span className="batch-saved-text">
                                {getSavingsBadge(resImg.originalSize, finalBytes, resImg.wasOptimized)}
                              </span>
                            </>
                          )}
                          {item.status === "error" && (
                            <span className="batch-error-text">{item.error}</span>
                          )}
                        </span>
                      </div>

                      <div
                        className={`batch-progress-track status-${item.status}`}
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={item.progress ?? (item.status === "done" ? 100 : 0)}
                        aria-label={`Conversion progress for ${item.file.name}`}
                      >
                        <div
                          className={`batch-progress-fill ${
                            item.status === "uploading" && (item.progress ?? 0) >= 85
                              ? "is-processing"
                              : ""
                          }`}
                          style={{
                            width: `${
                              item.status === "done" || item.status === "error"
                                ? 100
                                : item.status === "uploading"
                                  ? item.progress ?? 10
                                  : 0
                            }%`
                          }}
                        />
                      </div>

                      <div className="batch-row-actions">
                        {item.status === "uploading" && (
                          <span className="batch-spinner" aria-label="Converting" />
                        )}

                        {item.status === "done" && resImg && (
                          <>
                            <button
                              type="button"
                              className="icon-btn icon-view"
                              title="View conversion info"
                              aria-label={`View info for ${getConvertedFileName(resImg)}`}
                              onClick={() => setViewedImage(resImg)}
                            >
                              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                                <circle cx="12" cy="12" r="3" />
                              </svg>
                            </button>

                            <button
                              type="button"
                              className="icon-btn icon-download"
                              title="Download WebP"
                              aria-label={`Download ${getConvertedFileName(resImg)}`}
                              onClick={() => handleDownload(resImg._id)}
                            >
                              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                                <polyline points="7 10 12 15 17 10" />
                                <line x1="12" y1="15" x2="12" y2="3" />
                              </svg>
                            </button>
                          </>
                        )}

                        <button
                          type="button"
                          className="icon-btn icon-close"
                          title="Remove from list"
                          aria-label={`Remove ${item.file.name}`}
                          disabled={loading}
                          onClick={() => handleRemoveBatchItem(item.id)}
                        >
                          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                            <line x1="18" y1="6" x2="6" y2="18" />
                            <line x1="6" y1="6" x2="18" y2="18" />
                          </svg>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </section>

        <section className="panel gallery-panel">
          <div className="gallery-header">
            <div className="gallery-title-wrap">
              <h2>Recently uploaded images</h2>
              {pagination.totalImages > 0 && (
                <span className="count-pill">{pagination.totalImages}</span>
              )}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              {pagination.totalPages > 1 && (
                <span className="muted">
                  Page {pagination.page} of {pagination.totalPages}
                </span>
              )}
              {pagination.totalImages > 0 && (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={handleDeleteAllGallery}
                  disabled={deletingAll}
                  style={{ color: "#b91c1c", borderColor: "#fecaca" }}
                >
                  {deletingAll ? "Deleting..." : "Delete all"}
                </button>
              )}
            </div>
          </div>

          {galleryError && <p className="error" role="alert">{galleryError}</p>}

          {images.length === 0 ? (
            <div className="empty-gallery">
              <p className="muted">No images uploaded yet. Drop or select an image above to optimize it.</p>
            </div>
          ) : (
            <>
              <div className="gallery gallery-5">
                {images.map((image) => {
                  const shortTag = getShortSavingsTag(
                    image.originalSize,
                    image.finalSize ?? image.convertedSize,
                    image.wasOptimized
                  );

                  return (
                    <figure key={image._id} className="gallery-card">
                      <div className="gallery-thumb">
                        {shortTag && <span className="thumb-badge">{shortTag}</span>}
                        <img
                          src={`${API_BASE_URL}${image.imageUrl}`}
                          alt={getConvertedFileName(image)}
                        />
                        <div className="thumb-overlay">
                          <button
                            type="button"
                            className="icon-btn icon-download"
                            title="Download WebP"
                            aria-label={`Download ${getConvertedFileName(image)}`}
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
                            aria-label={`Delete ${getConvertedFileName(image)}`}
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
                            aria-label={`View info for ${getConvertedFileName(image)}`}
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
                        <span className="caption-name" title={getConvertedFileName(image)}>
                          {getConvertedFileName(image)}
                        </span>
                        {image.originalFormat && (
                          <span className="caption-tag">
                            {image.wasOptimized === false
                              ? `${image.originalFormat} · kept`
                              : `${image.originalFormat} → ${image.format || "webp"}`}
                          </span>
                        )}
                      </figcaption>
                    </figure>
                  );
                })}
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
    <div className="modal-card modal-card-wide" onClick={(e) => e.stopPropagation()}>
      <div className="modal-header">
        <h2 id="modal-image-title">Converted Image Details</h2>
        <div className="modal-actions">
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

      {/* Savings banner — unchanged style */}
      <div className="savings-banner">
        <div className="size-compare">
          <span>{formatSize(viewedImage.originalSize)}</span>
          <span className="arrow" aria-hidden="true">→</span>
          <strong>{formatSize(viewedImage.finalSize ?? viewedImage.convertedSize)}</strong>
        </div>
        <span className="savings-pill">
          {getSavingsBadge(
            viewedImage.originalSize,
            viewedImage.finalSize ?? viewedImage.convertedSize,
            viewedImage.wasOptimized
          )}
        </span>
      </div>

      {/* Side-by-side Original vs Converted */}
      <div className="modal-compare">
        {/* LEFT: Original */}
        <div className="compare-card preview-card">
          <div className="compare-header">
            <div className="compare-title-group">
              <span className="card-badge original-badge">Original</span>
              <span className="file-meta" title={viewedImage.originalFileName}>
                {viewedImage.originalFileName || viewedImage.fileName || "—"}
              </span>
            </div>
            <span className="size-tag">{formatSize(viewedImage.originalSize)}</span>
          </div>

          <div className="studio-frame modal-frame">
            <img
              src={`${API_BASE_URL}${viewedImage.imageUrl}`}
              alt="Original"
            />
          </div>

          <dl className="stats-grid">
            <div>
              <dt>Format</dt>
              <dd>{(viewedImage.originalFormat || "—").toUpperCase()}</dd>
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
              <dt>Uploaded on</dt>
              <dd>
                {viewedImage.createdAt
                  ? new Date(viewedImage.createdAt).toLocaleString()
                  : "—"}
              </dd>
            </div>
          </dl>
        </div>

        {/* RIGHT: Converted */}
        <div className="compare-card result">
                   <div className="compare-header">
            <div className="compare-title-group">
              <span className="result-check" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              </span>
              <span className="file-meta" title={getConvertedFileName(viewedImage)}>
                {getConvertedFileName(viewedImage)}
              </span>
            </div>
            <div className="result-header-actions">
              <span className="size-tag">
                {formatSize(viewedImage.finalSize ?? viewedImage.convertedSize)}
              </span>
              <button
                type="button"
                className="icon-btn icon-download"
                title="Download WebP"
                aria-label="Download converted WebP"
                onClick={() => handleDownload(viewedImage._id)}
              >
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="7 10 12 15 17 10" />
                  <line x1="12" y1="15" x2="12" y2="3" />
                </svg>
              </button>
            </div>
          </div>

          <div className="studio-frame modal-frame">
            <img
              src={`${API_BASE_URL}${viewedImage.imageUrl}`}
              alt={getConvertedFileName(viewedImage)}
            />
          </div>

          <dl className="stats-grid">
            <div>
              <dt>Format</dt>
              <dd>
                {viewedImage.isAnimated
                  ? `${(viewedImage.format || "webp").toUpperCase()} (animated)`
                  : (viewedImage.format || "webp").toUpperCase()}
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
              <dt>Uploaded on</dt>
              <dd>
                {viewedImage.createdAt
                  ? new Date(viewedImage.createdAt).toLocaleString()
                  : "—"}
              </dd>
            </div>
            
          </dl>
        </div>
      </div>
    </div>
  </div>
)}
      </main>
    </div>
  );
}