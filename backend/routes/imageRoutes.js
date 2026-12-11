const express = require("express");
const multer = require("multer");
const sharp = require("sharp");
const path = require("path");
const crypto = require("crypto");
const fs = require("fs/promises");
const mongoose = require("mongoose");

const Image = require("../models/Image");

const router = express.Router();

const MAX_FILE_SIZE = 3 * 1024 * 1024; // 3 MB
const MAX_INPUT_PIXELS = 40_000_000;   // 40 million pixels safety limit
const MAX_ANIMATED_FRAMES = 150;       // Max frames for animated images

// Fallback quality steps used ONLY for non-WebP images if quality 80 is larger than original.
const FALLBACK_QUALITIES = [70, 60, 50, 40];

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

const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: MAX_FILE_SIZE,
        files: 1
    }
});

// Reject SVGs that contain scripts, XML entities, or external URLs.
function validateSvgSafety(buffer) {
    const svgText = buffer.toString("utf8");
    const forbiddenPatterns = [
        /<!DOCTYPE/i,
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
    let outputPath = null;
    let convertedBuffer = null;
    let bufferToSave = null;

    try {
        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: "Please choose an image to upload."
            });
        }

        if (!req.file.buffer || req.file.buffer.length === 0) {
            return res.status(400).json({
                success: false,
                message: "The uploaded file is empty."
            });
        }

        // Step 1: Inspect the actual file bytes with Sharp (never trust extension or MIME type).
        let metadata;
        try {
            metadata = await sharp(req.file.buffer, {
                limitInputPixels: MAX_INPUT_PIXELS
            }).metadata();
        } catch (readError) {
            return res.status(400).json({
                success: false,
                message: "Invalid or corrupted image file. Please upload a supported image."
            });
        }

        if (!metadata.format || !ALLOWED_FORMATS.has(metadata.format)) {
            return res.status(400).json({
                success: false,
                message: `Unsupported image format (${metadata.format || "unknown"}). Supported formats: JPG, PNG, WebP, GIF, TIFF, AVIF, and SVG.`
            });
        }

        // Step 2: Format-specific safety checks.
        if (metadata.format === "svg" && !validateSvgSafety(req.file.buffer)) {
            return res.status(400).json({
                success: false,
                message: "SVG file contains unsafe scripts or external references and was rejected."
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

        // Step 3: Configure Sharp options based on format.
        const sharpOptions = {
            limitInputPixels: MAX_INPUT_PIXELS
        };

        if (isAnimated) {
            sharpOptions.animated = true;
        } else if (metadata.format === "tiff") {
            // Only convert the first page of multi-page TIFF files.
            sharpOptions.page = 0;
        }

        const originalSize = req.file.buffer.length;
        const isAlreadyWebp = metadata.format === "webp";

        // Step 4: Decode and convert to WebP in memory (quality: 80 first).
        let outputInfo;
        try {
            const firstPass = await sharp(req.file.buffer, sharpOptions)
                .rotate()
                .webp({ quality: 80, effort: 6 })
                .toBuffer({ resolveWithObject: true });

            convertedBuffer = firstPass.data;
            outputInfo = firstPass.info;

            // If non-WebP is still >= original size (e.g., an already-compressed JPEG),
            // step down quality automatically until the WebP is smaller than the original.
            if (!isAlreadyWebp && convertedBuffer.length >= originalSize) {
                for (const quality of FALLBACK_QUALITIES) {
                    const nextPass = await sharp(req.file.buffer, sharpOptions)
                        .rotate()
                        .webp({ quality, effort: 6 })
                        .toBuffer({ resolveWithObject: true });

                    // Keep whichever buffer is smallest so far.
                    if (nextPass.data.length < convertedBuffer.length) {
                        convertedBuffer = null;
                        convertedBuffer = nextPass.data;
                        outputInfo = nextPass.info;
                    }

                    if (convertedBuffer.length < originalSize) {
                        break;
                    }
                }
            }
        } catch (convertError) {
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

            if (details.includes("pixel limit")) {
                return res.status(400).json({
                    success: false,
                    message: "Image dimensions are too large to process safely (max 40 million pixels)."
                });
            }

            return res.status(400).json({
                success: false,
                message: "Image could not be decoded or converted. The file may be corrupted or use an unsupported codec."
            });
        }

        // Step 5: Smart Skip decision.
        // - Non-WebP formats always save the converted WebP buffer.
        // - Already-WebP uploads keep the original file if re-encoding was not smaller.
        const convertedWebpSize = convertedBuffer.length;
        const wasOptimized = !isAlreadyWebp || convertedWebpSize < originalSize;

        const detectedFormat =
            metadata.format === "heif" && metadata.compression === "av1"
                ? "avif"
                : metadata.format === "heif"
                    ? "heic"
                    : metadata.format;

        const finalFormat = "webp";
        const fileExtension = ".webp";

        if (wasOptimized) {
            bufferToSave = convertedBuffer;
        } else {
            // Only reached for already-WebP uploads when quality 80 was not smaller.
            bufferToSave = req.file.buffer;
            convertedBuffer = null;
        }

        const finalSize = bufferToSave.length;

        // Step 6: Write the winning buffer to disk using a safe UUID filename.
        const uploadDirectory = path.join(__dirname, "../uploads/images");
        await fs.mkdir(uploadDirectory, { recursive: true });

        const fileName = `${crypto.randomUUID()}${fileExtension}`;
        outputPath = path.join(uploadDirectory, fileName);

        await fs.writeFile(outputPath, bufferToSave);

        // Release buffer references now that the file is safely on disk.
        bufferToSave = null;
        convertedBuffer = null;
        req.file.buffer = null;

        const originalFileName = path
            .basename(req.file.originalname || "uploaded-image")
            .slice(0, 180);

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

        // Step 7: Save metadata in MongoDB.
        const savedImage = await Image.create({
            originalFileName,
            fileName,
            imageUrl: `/uploads/images/${fileName}`,
            format: finalFormat,
            width: finalWidth,
            height: finalHeight,
            originalFormat: detectedFormat,
            originalSize,
            finalSize,
            convertedSize: finalSize,
            wasOptimized,
            isAnimated
        });

        return res.status(201).json({
            success: true,
            message: wasOptimized
                ? "Image converted to WebP and saved successfully."
                : "Original WebP kept (already optimal; re-encoding was not smaller).",
            image: savedImage
        });
    } catch (error) {
        if (outputPath) {
            await fs.unlink(outputPath).catch(() => {});
        }

        console.error("Image upload/conversion error:", error);
        return res.status(500).json({
            success: false,
            message: "Server error while saving the image."
        });
    } finally {
        // Ensure all buffer references are cleared on every code path to prevent memory retention.
        convertedBuffer = null;
        bufferToSave = null;
        if (req.file) {
            req.file.buffer = null;
        }
    }
});

// GET /api/images?page=1&limit=12 (Paginated list)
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

// GET /api/images/:id/download (Forces browser download with clean WebP filename)
router.get("/:id/download", async (req, res) => {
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

        try {
            await fs.access(filePath);
        } catch {
            return res.status(404).json({
                success: false,
                message: "Image file is missing on the server."
            });
        }

        const baseName = path
            .parse(image.originalFileName || "converted-image")
            .name
            .replace(/[^a-zA-Z0-9._-]/g, "_");
        const downloadName = `${baseName || "converted-image"}.${image.format || "webp"}`;

        return res.download(filePath, downloadName);
    } catch (error) {
        console.error("Image download error:", error);
        return res.status(500).json({
            success: false,
            message: "Could not download image."
        });
    }
});

// DELETE /api/images/:id (Removes file from disk and record from MongoDB)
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

        try {
            await fs.unlink(filePath);
        } catch (unlinkError) {
            // If file is already missing on disk, still allow DB cleanup
            if (unlinkError.code !== "ENOENT") {
                throw unlinkError;
            }
        }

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

// Multer errors (for example, file too large) are handled here.

// Multer errors (for example, file too large) are handled here.
router.use((error, req, res, next) => {
    if (error instanceof multer.MulterError) {
        let message = error.message;
        if (error.code === "LIMIT_FILE_SIZE") {
            message = "Image must be 3 MB or smaller.";
        } else if (error.code === "LIMIT_FILE_COUNT") {
            message = "Please upload only one image at a time.";
        }

        return res.status(400).json({ success: false, message });
    }

    if (error) {
        return res.status(400).json({ success: false, message: error.message });
    }

    next();
});

module.exports = router;