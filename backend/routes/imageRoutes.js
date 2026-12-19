const express = require("express");
const multer = require("multer");
const sharp = require("sharp");
const path = require("path");
const crypto = require("crypto");
const fs = require("fs/promises");
const os = require("os");
const mongoose = require("mongoose");
const JSZip = require("jszip");

const Image = require("../models/Image");

const router = express.Router();

// Keep Sharp memory usage low on 512 MB cloud servers (Render free tier)
sharp.cache(false);
sharp.concurrency(1);

const MAX_ANIMATED_FRAMES = 150;            // Max frames for animated images
const TARGET_MAX_BYTES = 150 * 1024;        // 150 KB target output size
const MAX_MONGO_DOC_BYTES = 15 * 1024 * 1024; // MongoDB BSON single-doc limit is 16 MB

// Verified native input formats supported by this Sharp/libvips build.
const ALLOWED_FORMATS = new Set([
    "jpeg",
    "png",
    "webp",
    "gif",
    "tiff",
    "svg",
    "heif" // Covers AVIF (and HEIC if an HEVC decoder is present)
]);

// Stream uploaded files to OS temp directory; single mode allows up to 100 MB, batch mode enforces 10 MB inside route.
const upload = multer({
    dest: os.tmpdir(),
    limits: {
        files: 1,
        fileSize: 100 * 1024 * 1024
    }
});

function validateSvgSafety(buffer) {
    const svgText = buffer.toString("utf8");
    const forbiddenPatterns = [
        /<!DOCTYPE[^>]*\[/i,
        /<!ENTITY/i,
        /<script\b/i,
        /<foreignObject\b/i,
        /\bon[a-z]+\s*=/i,
        /(?:href|xlink:href|src)\s*=\s*["']\s*(?:https?:|file:|ftp:|javascript:|\/\/)/i,
        /url\(\s*["']?\s*(?:https?:|file:|ftp:|javascript:|\/\/)/i
    ];

    return !forbiddenPatterns.some((pattern) => pattern.test(svgText));
}

router.post("/upload", upload.single("image"), async (req, res) => {
    let tempOutputPath = null;
    let convertedBuffer = null;

    try {
        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: "Please choose an image to upload."
            });
        }

        if (!req.file.size || req.file.size === 0) {
            return res.status(400).json({
                success: false,
                message: "The uploaded file is empty."
            });
        }

        const uploadMode = req.query.mode === "batch" ? "batch" : "single";
        const isBatchMode = uploadMode === "batch";

        // Enforce batch-only safety limits (single mode allows large uploads)
        if (isBatchMode && req.file.size > 10 * 1024 * 1024) {
            return res.status(400).json({
                success: false,
                message: "Batch upload limit is 10 MB per image."
            });
        }

        if (process.env.RENDER && isBatchMode && req.file.size > 2 * 1024 * 1024) {
            const handle = await fs.open(req.file.path, "r");
            const headBuf = Buffer.alloc(1024);
            const { bytesRead } = await handle.read(headBuf, 0, 1024, 0);
            await handle.close();

            const headText = headBuf.subarray(0, bytesRead).toString("utf8").trimStart().toLowerCase();
            const isSvgInput =
                path.extname(req.file.originalname || "").toLowerCase() === ".svg" ||
                headText.includes("<svg") ||
                headText.includes("<!doctype svg");

            if (isSvgInput) {
                return res.status(400).json({
                    success: false,
                    message: "In batch mode, SVG files over 2 MB exceed the free 512 MB server memory limit."
                });
            }

            const isAvifInput = headBuf.subarray(4, 12).toString("ascii").startsWith("ftypavif");
            if (req.file.size > 5 * 1024 * 1024 && isAvifInput) {
                return res.status(400).json({
                    success: false,
                    message: "In batch mode, AVIF files over 5 MB exceed the free 512 MB server memory limit."
                });
            }
        }

        const pixelLimit = process.env.RENDER ? 60_000_000 : false;

        // Step 1: Inspect the actual file bytes with Sharp
        let metadata;
        try {
            metadata = await sharp(req.file.path, {
                limitInputPixels: pixelLimit,
                failOn: "none"
            }).metadata();
        } catch (readError) {
            console.error("Sharp metadata error:", readError.message);
            return res.status(400).json({
                success: false,
                message: "Invalid, corrupted, or ultra-high-resolution image (>60 MP on free server)."
            });
        }

        if (!metadata.format || !ALLOWED_FORMATS.has(metadata.format)) {
            return res.status(400).json({
                success: false,
                message: `Unsupported image format (${metadata.format || "unknown"}). Supported formats: JPG, PNG, WebP, GIF, TIFF, AVIF, and SVG.`
            });
        }

        // Step 2: Format-specific safety checks
        if (metadata.format === "svg") {
            let svgBuffer = await fs.readFile(req.file.path);
            const isSafeSvg = validateSvgSafety(svgBuffer);
            svgBuffer = null;
            if (!isSafeSvg) {
                return res.status(400).json({
                    success: false,
                    message: "SVG file contains unsafe scripts or external references and was rejected."
                });
            }
        }

        if (
            isBatchMode &&
            process.env.RENDER &&
            (metadata.format === "heif" || metadata.format === "gif") &&
            req.file.size > 5 * 1024 * 1024
        ) {
            return res.status(400).json({
                success: false,
                message: "In batch mode, GIF and AVIF files over 5 MB exceed the free 512 MB server memory limit."
            });
        }

        const isAnimated =
            (metadata.format === "gif" || metadata.format === "webp") &&
            (metadata.pages || 1) > 1;

        if (isAnimated && metadata.pages > MAX_ANIMATED_FRAMES) {
            return res.status(400).json({
                success: false,
                message: `Animated image exceeds the maximum limit of ${MAX_ANIMATED_FRAMES} frames.`
            });
        }

        // Step 3: Configure Sharp options
        const needsRotation = Boolean(metadata.orientation && metadata.orientation > 1);
        const sharpOptions = {
            limitInputPixels: pixelLimit,
            failOn: "none",
            sequentialRead: !needsRotation && !isAnimated && metadata.format !== "svg"
        };

        if (isAnimated) {
            sharpOptions.animated = true;
        } else if (metadata.format === "tiff") {
            sharpOptions.page = 0;
        }

        const originalSize = req.file.size;
        const isClientPreOptimized = req.body?.clientPreOptimized === "true";
        const parsedClientSize = Number.parseInt(req.body?.clientOriginalSize, 10);
        const hasValidClientMeta =
            isClientPreOptimized &&
            Number.isFinite(parsedClientSize) &&
            parsedClientSize > 0;

        const effectiveOriginalSize = hasValidClientMeta ? parsedClientSize : originalSize;
        const isAlreadyWebp = !hasValidClientMeta && metadata.format === "webp";
        const totalPixels = (metadata.width || 0) * (metadata.height || 0);
        const isHeavyImage = originalSize > 1.5 * 1024 * 1024 || totalPixels > 12_000_000;
        const encodingEffort = isHeavyImage ? (uploadMode === "single" ? 2 : 1) : 3;

        const detectedFormat =
            metadata.format === "heif" && metadata.compression === "av1"
                ? "avif"
                : metadata.format === "heif"
                    ? "heic"
                    : metadata.format;

        const allowedClientFormats = new Set(["jpg", "jpeg", "jfif", "png", "webp", "avif", "svg"]);
        const rawClientFmt = String(req.body?.clientOriginalFormat || "").toLowerCase();
        const effectiveOriginalFormat =
            hasValidClientMeta && allowedClientFormats.has(rawClientFmt)
                ? rawClientFmt
                : detectedFormat;

        const finalFormat = "webp";
        const fileExtension = ".webp";
        const fileName = `${crypto.randomUUID()}${fileExtension}`;
        tempOutputPath = path.join(os.tmpdir(), fileName);

        // Step 4 & 5: Convert to WebP
        let outputInfo;
        let wasOptimized = true;
        let finalSize;
        let finalBuffer;

        try {
            let basePipeline = sharp(req.file.path, sharpOptions);
            if (needsRotation) basePipeline = basePipeline.rotate();

            if (!isAnimated && totalPixels > 16_000_000) {
                basePipeline = basePipeline.resize({
                    width: 3840,
                    height: 3840,
                    fit: "inside",
                    withoutEnlargement: true
                });
            }

            if (isHeavyImage && (!isAlreadyWebp || originalSize > TARGET_MAX_BYTES)) {
                outputInfo = await basePipeline
                    .webp({
                        quality: uploadMode === "single" ? 80 : 75,
                        alphaQuality: 85,
                        effort: encodingEffort,
                        smartSubsample: true
                    })
                    .toFile(tempOutputPath);

                finalSize = outputInfo.size;

                if (finalSize >= effectiveOriginalSize && !isAnimated) {
                    let retryPipeline = sharp(req.file.path, sharpOptions);
                    if (needsRotation) retryPipeline = retryPipeline.rotate();
                    if (totalPixels > 16_000_000) {
                        retryPipeline = retryPipeline.resize({
                            width: 3840,
                            height: 3840,
                            fit: "inside",
                            withoutEnlargement: true
                        });
                    }
                    const retryInfo = await retryPipeline
                        .webp({
                            quality: 70,
                            alphaQuality: 80,
                            effort: 2,
                            smartSubsample: true
                        })
                        .toFile(tempOutputPath);
                    finalSize = retryInfo.size;
                    outputInfo = retryInfo;
                }

                wasOptimized = true;
                finalBuffer = await fs.readFile(tempOutputPath);
            } else {
                let firstPass = await basePipeline
                    .webp({
                        quality: 80,
                        alphaQuality: 85,
                        effort: encodingEffort,
                        smartSubsample: true
                    })
                    .toBuffer({ resolveWithObject: true });

                convertedBuffer = firstPass.data;
                outputInfo = firstPass.info;
                firstPass = null;

                if ((metadata.format === "png" || metadata.format === "svg") && originalSize <= 500 * 1024) {
                    let losslessPipeline = sharp(req.file.path, sharpOptions);
                    if (needsRotation) losslessPipeline = losslessPipeline.rotate();

                    let losslessPass = await losslessPipeline
                        .webp({
                            lossless: true,
                            effort: encodingEffort
                        })
                        .toBuffer({ resolveWithObject: true });

                    if (losslessPass.data.length < convertedBuffer.length) {
                        convertedBuffer = null;
                        convertedBuffer = losslessPass.data;
                        outputInfo = losslessPass.info;
                    }
                    losslessPass = null;
                }

                const needsSmaller =
                    convertedBuffer.length > TARGET_MAX_BYTES ||
                    convertedBuffer.length >= effectiveOriginalSize;

                if (!isHeavyImage && needsSmaller && !isAlreadyWebp) {
                    const qualitiesToTry = isAnimated ? [65] : [75, 72];

                    for (const quality of qualitiesToTry) {
                        let qPipeline = sharp(req.file.path, sharpOptions);
                        if (needsRotation) qPipeline = qPipeline.rotate();

                        let qPass = await qPipeline
                            .webp({
                                quality,
                                alphaQuality: 80,
                                effort: 2,
                                smartSubsample: true
                            })
                            .toBuffer({ resolveWithObject: true });

                        if (qPass.data.length < convertedBuffer.length) {
                            convertedBuffer = null;
                            convertedBuffer = qPass.data;
                            outputInfo = qPass.info;
                        }
                        qPass = null;

                        if (
                            convertedBuffer.length <= TARGET_MAX_BYTES &&
                            convertedBuffer.length < effectiveOriginalSize
                        ) {
                            break;
                        }
                    }
                }

                const convertedWebpSize = convertedBuffer.length;
                wasOptimized =
                    !isAlreadyWebp ||
                    convertedWebpSize < effectiveOriginalSize;

                if (wasOptimized) {
                    finalBuffer = convertedBuffer;
                    finalSize = convertedWebpSize;
                } else {
                    finalBuffer = await fs.readFile(req.file.path);
                    finalSize = originalSize;
                }

                convertedBuffer = null;
            }
        } catch (convertError) {
            console.error("Sharp conversion error:", convertError.message);
            const details = (convertError.message || "").toLowerCase();
            if (
                metadata.format === "heif" &&
                (details.includes("hevc") || details.includes("compression") || details.includes("unsupported"))
            ) {
                return res.status(400).json({
                    success: false,
                    message: "HEIC (HEVC) images require an HEVC decoder not included in the prebuilt Sharp library. AVIF and other formats are supported."
                });
            }

            return res.status(400).json({
                success: false,
                message: "Image could not be decoded or converted. The file may be corrupted or use an unsupported codec."
            });
        }

        if (!finalBuffer || finalBuffer.length > MAX_MONGO_DOC_BYTES) {
            return res.status(400).json({
                success: false,
                message: "Converted image exceeds the 15 MB MongoDB storage limit per image."
            });
        }

        const rawOriginalName =
            (hasValidClientMeta && req.body?.clientOriginalFileName) ||
            req.file.originalname ||
            "uploaded-image";
        const originalFileName = path.basename(rawOriginalName).slice(0, 180);

        const finalWidth = wasOptimized
            ? (outputInfo.width || metadata.width)
            : metadata.width;
        const finalHeight = wasOptimized
            ? (isAnimated
                ? (outputInfo.pageHeight || metadata.height || outputInfo.height)
                : (outputInfo.height || metadata.height))
            : (isAnimated
                ? (metadata.pageHeight || metadata.height)
                : metadata.height);

        // Step 7: Save BOTH metadata AND image binary data permanently in MongoDB Atlas!
        const imageId = new mongoose.Types.ObjectId();
        const savedDoc = await Image.create({
            _id: imageId,
            originalFileName,
            fileName,
            imageUrl: `/api/images/${imageId}/file`,
            format: finalFormat,
            mimeType: "image/webp",
            imageData: finalBuffer,
            width: finalWidth,
            height: finalHeight,
            originalFormat: effectiveOriginalFormat,
            originalSize: effectiveOriginalSize,
            finalSize,
            convertedSize: finalSize,
            wasOptimized,
            isAnimated
        });

        finalBuffer = null;

        // Return clean JSON without the binary imageData buffer
        const imageResponse = savedDoc.toObject();
        delete imageResponse.imageData;

        return res.status(201).json({
            success: true,
            message: wasOptimized
                ? "Image converted to WebP and saved successfully."
                : "Original WebP kept (already optimal; re-encoding was not smaller).",
            image: imageResponse
        });
    } catch (error) {
        console.error("Image upload/conversion error:", error);
        return res.status(500).json({
            success: false,
            message: "Server error while saving the image."
        });
    } finally {
        convertedBuffer = null;
        if (tempOutputPath) {
            await fs.unlink(tempOutputPath).catch(() => {});
        }
        if (req.file?.path) {
            await fs.unlink(req.file.path).catch(() => {});
        }
    }
});

// GET /api/images?page=1&limit=5 (Paginated list - imageData is excluded automatically)
router.get("/", async (req, res) => {
    try {
        const parsedPage = Number.parseInt(req.query.page, 10);
        const parsedLimit = Number.parseInt(req.query.limit, 10);

        const page = Number.isNaN(parsedPage) || parsedPage < 1 ? 1 : parsedPage;
        const limit = Number.isNaN(parsedLimit) || parsedLimit < 1
            ? 5
            : Math.min(parsedLimit, 50);

        const skip = (page - 1) * limit;

        const [images, totalImages] = await Promise.all([
            Image.find().sort({ createdAt: -1 }).skip(skip).limit(limit),
            Image.countDocuments()
        ]);

        const totalPages = Math.max(1, Math.ceil(totalImages / limit));

        res.json({
            success: true,
            images,
            pagination: {
                page,
                limit,
                totalImages,
                totalPages,
                hasNextPage: page < totalPages,
                hasPrevPage: page > 1
            }
        });
    } catch (error) {
        console.error("Could not fetch images:", error);
        res.status(500).json({
            success: false,
            message: "Could not fetch images."
        });
    }
});

// GET /api/images/:id/file (Serves the WebP image directly from MongoDB Atlas)
router.get("/:id/file", async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Invalid image ID." });
        }

        const image = await Image.findById(id).select("+imageData mimeType fileName");
        if (!image) {
            return res.status(404).json({ success: false, message: "Image not found." });
        }

        if (image.imageData && image.imageData.length > 0) {
            res.setHeader("Content-Type", image.mimeType || "image/webp");
            res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
            res.setHeader("X-Content-Type-Options", "nosniff");
            return res.send(image.imageData);
        }

        // Legacy fallback if an older image exists on disk
        const safeStoredName = path.basename(image.fileName);
        const filePath = path.join(__dirname, "../uploads/images", safeStoredName);
        try {
            await fs.access(filePath);
            res.setHeader("X-Content-Type-Options", "nosniff");
            return res.sendFile(filePath);
        } catch {
            return res.status(404).json({
                success: false,
                message: "Image file is no longer available."
            });
        }
    } catch (error) {
        console.error("Image serve error:", error);
        return res.status(500).json({ success: false, message: "Could not load image." });
    }
});

// GET /api/images/:id/download (Forces browser download directly from MongoDB Atlas)
router.get("/:id/download", async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid image ID."
            });
        }

        const image = await Image.findById(id).select("+imageData originalFileName fileName format mimeType");
        if (!image) {
            return res.status(404).json({
                success: false,
                message: "Image not found."
            });
        }

        const baseName = path
            .parse(image.originalFileName || "converted-image")
            .name
            .replace(/[^a-zA-Z0-9._-]/g, "_");
        const downloadName = `${baseName || "converted-image"}.${image.format || "webp"}`;

        if (image.imageData && image.imageData.length > 0) {
            res.setHeader("Content-Type", image.mimeType || "image/webp");
            res.setHeader("Content-Disposition", `attachment; filename="${downloadName}"`);
            res.setHeader("X-Content-Type-Options", "nosniff");
            return res.send(image.imageData);
        }

        // Legacy disk fallback
        const safeStoredName = path.basename(image.fileName);
        const filePath = path.join(__dirname, "../uploads/images", safeStoredName);
        try {
            await fs.access(filePath);
            return res.download(filePath, downloadName);
        } catch {
            return res.status(404).json({
                success: false,
                message: "Image file is missing on the server."
            });
        }
    } catch (error) {
        console.error("Image download error:", error);
        return res.status(500).json({
            success: false,
            message: "Could not download image."
        });
    }
});

// POST /api/images/download-zip (Downloads multiple converted images as a single ZIP from MongoDB Atlas)
router.post("/download-zip", async (req, res) => {
    try {
        const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
        const validIds = ids.filter((id) => mongoose.Types.ObjectId.isValid(id)).slice(0, 50);

        if (validIds.length === 0) {
            return res.status(400).json({
                success: false,
                message: "No valid image IDs provided for ZIP download."
            });
        }

        const images = await Image.find({ _id: { $in: validIds } }).select("+imageData originalFileName fileName format");
        if (images.length === 0) {
            return res.status(404).json({
                success: false,
                message: "No matching images found."
            });
        }

        const zip = new JSZip();
        const usedNames = new Map();
        let addedCount = 0;

        for (const image of images) {
            let fileBuffer = image.imageData;

            if (!fileBuffer || fileBuffer.length === 0) {
                const safeStoredName = path.basename(image.fileName);
                const filePath = path.join(__dirname, "../uploads/images", safeStoredName);
                try {
                    fileBuffer = await fs.readFile(filePath);
                } catch {
                    continue;
                }
            }

            const baseName = path
                .parse(image.originalFileName || "converted-image")
                .name
                .replace(/[^a-zA-Z0-9._-]/g, "_") || "converted-image";
            const ext = `.${image.format || "webp"}`;

            const count = (usedNames.get(`${baseName}${ext}`) || 0) + 1;
            usedNames.set(`${baseName}${ext}`, count);
            const entryName = count === 1 ? `${baseName}${ext}` : `${baseName} (${count})${ext}`;

            zip.file(entryName, fileBuffer);
            addedCount += 1;
        }

        if (addedCount === 0) {
            return res.status(404).json({
                success: false,
                message: "Image files are no longer available."
            });
        }

        const zipBuffer = await zip.generateAsync({
            type: "nodebuffer",
            compression: "DEFLATE",
            compressionOptions: { level: 6 }
        });

        res.setHeader("Content-Type", "application/zip");
        res.setHeader("Content-Disposition", 'attachment; filename="converted-webp-images.zip"');
        return res.send(zipBuffer);
    } catch (error) {
        console.error("Batch ZIP download error:", error);
        return res.status(500).json({
            success: false,
            message: "Could not create ZIP file."
        });
    }
});

// DELETE /api/images (Deletes ALL images from MongoDB Atlas + any legacy disk files)
router.delete("/", async (req, res) => {
    try {
        const allImages = await Image.find();

        if (allImages.length === 0) {
            return res.json({
                success: true,
                message: "No images to delete.",
                deletedCount: 0
            });
        }

        const uploadDirectory = path.join(__dirname, "../uploads/images");
        for (const image of allImages) {
            const safeStoredName = path.basename(image.fileName);
            const filePath = path.join(uploadDirectory, safeStoredName);
            await fs.unlink(filePath).catch(() => {});
        }

        const result = await Image.deleteMany({});

        return res.json({
            success: true,
            message: `Deleted ${result.deletedCount} image(s) successfully.`,
            deletedCount: result.deletedCount
        });
    } catch (error) {
        console.error("Delete all images error:", error);
        return res.status(500).json({
            success: false,
            message: "Could not delete all images."
        });
    }
});

// DELETE /api/images/:id (Removes record + imageData from MongoDB Atlas)
router.delete("/:id", async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid image ID."
            });
        }

        const image = await Image.findById(id);
        if (!image) {
            return res.status(404).json({
                success: false,
                message: "Image not found."
            });
        }

        const safeStoredName = path.basename(image.fileName);
        const filePath = path.join(__dirname, "../uploads/images", safeStoredName);
        await fs.unlink(filePath).catch(() => {});

        await Image.findByIdAndDelete(id);

        return res.json({
            success: true,
            message: "Image deleted successfully.",
            deletedId: id
        });
    } catch (error) {
        console.error("Image delete error:", error);
        return res.status(500).json({
            success: false,
            message: "Could not delete image."
        });
    }
});

// Multer errors are handled here.
router.use((error, req, res, next) => {
    if (error instanceof multer.MulterError) {
        let message = error.message;
        if (error.code === "LIMIT_FILE_COUNT") {
            message = "Please upload only one image at a time.";
        } else if (error.code === "LIMIT_FILE_SIZE") {
            message = "File exceeds the 100 MB upload limit.";
        }
        return res.status(400).json({ success: false, message });
    }

    if (error) {
        return res.status(400).json({ success: false, message: error.message });
    }

    next();
});

module.exports = router;