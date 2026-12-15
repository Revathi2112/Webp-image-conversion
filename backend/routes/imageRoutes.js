const express = require("express");
const multer = require("multer");
const sharp = require("sharp");
const path = require("path");
const crypto = require("crypto");
const fs = require("fs/promises");
const os = require("os");
const mongoose = require("mongoose");

const Image = require("../models/Image");

const router = express.Router();

const MAX_ANIMATED_FRAMES = 150; // Max frames for animated images

// Gentle fallback qualities (keeps high visual quality) used ONLY for non-WebP images
// if quality 82 is larger than or equal to the original size.
const FALLBACK_QUALITIES = [68, 62];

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

// Stream uploaded files to OS temp directory so unlimited-size uploads don't exhaust RAM.
const upload = multer({
    dest: os.tmpdir(),
    limits: {
        files: 1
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
    let outputPath = null;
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

        // Step 1: Inspect the actual file bytes with Sharp (unlimited pixels, ignore harmless EXIF warnings).
        let metadata;
        try {
            metadata = await sharp(req.file.path, {
                limitInputPixels: false,
                failOn: "none"
            }).metadata();
        } catch (readError) {
            console.error("Sharp metadata error:", readError.message);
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
        if (metadata.format === "svg") {
            const svgBuffer = await fs.readFile(req.file.path);
            if (!validateSvgSafety(svgBuffer)) {
                return res.status(400).json({
                    success: false,
                    message: "SVG file contains unsafe scripts or external references and was rejected."
                });
            }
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

        // Step 3: Configure Sharp options based on format (unlimited pixels).
        const sharpOptions = {
            limitInputPixels: false,
            failOn: "none"
        };

        if (isAnimated) {
            sharpOptions.animated = true;
        } else if (metadata.format === "tiff") {
            // Only convert the first page of multi-page TIFF files.
            sharpOptions.page = 0;
        }

        const originalSize = req.file.size;
        const isAlreadyWebp = metadata.format === "webp";

     // Use fast effort for large files (> 4 MB) so 10MB+ images convert quickly.
        const encodingEffort = originalSize > 4 * 1024 * 1024 ? 2 : 4;

       // Step 4: Decode and convert to high-quality, low-storage WebP.
        let outputInfo;
        try {
            const firstPass = await sharp(req.file.path, sharpOptions)
                .rotate()
                .webp({
                    quality: 75,
                    alphaQuality: 85,
                    effort: encodingEffort,
                    smartSubsample: true
                })
                .toBuffer({ resolveWithObject: true });

            convertedBuffer = firstPass.data;
            outputInfo = firstPass.info;

            // For small PNG/SVG graphics (<= 500 KB), also check lossless WebP (0% quality loss)
            // and keep whichever WebP is smaller.
            if ((metadata.format === "png" || metadata.format === "svg") && originalSize <= 500 * 1024) {
                const losslessPass = await sharp(req.file.path, sharpOptions)
                    .rotate()
                    .webp({
                        lossless: true,
                        effort: encodingEffort
                    })
                    .toBuffer({ resolveWithObject: true });

                if (losslessPass.data.length < convertedBuffer.length) {
                    convertedBuffer = losslessPass.data;
                    outputInfo = losslessPass.info;
                }
            }

            // Target at least 15% storage savings for non-WebP images before stopping.
            const targetMaxSize = Math.floor(originalSize * 0.85);

           if (!isAlreadyWebp && convertedBuffer.length > targetMaxSize) {
                for (const quality of FALLBACK_QUALITIES) {
                    const nextPass = await sharp(req.file.path, sharpOptions)
                        .rotate()
                        .webp({
                            quality,
                            alphaQuality: 85,
                            effort: encodingEffort,
                            smartSubsample: true
                        })
                        .toBuffer({ resolveWithObject: true });

                    if (nextPass.data.length < convertedBuffer.length) {
                        convertedBuffer = null;
                        convertedBuffer = nextPass.data;
                        outputInfo = nextPass.info;
                    }

                    if (convertedBuffer.length <= targetMaxSize) {
                        break;
                    }
                }
            }

            // Smart max-dimension cap (2048px) ONLY for huge static non-WebP photos
            // that still haven't saved at least 15% at original resolution.
            const maxDim = Math.max(metadata.width || 0, metadata.height || 0);
            if (!isAlreadyWebp && !isAnimated && convertedBuffer.length > targetMaxSize && maxDim > 2048) {
                const resizedPass = await sharp(req.file.path, sharpOptions)
                    .rotate()
                    .resize({
                        width: 2048,
                        height: 2048,
                        fit: "inside",
                        withoutEnlargement: true
                    })
                    .webp({
                        quality: 78,
                        alphaQuality: 85,
                        effort: encodingEffort,
                        smartSubsample: true
                    })
                    .toBuffer({ resolveWithObject: true });

                if (resizedPass.data.length < convertedBuffer.length) {
                    convertedBuffer = null;
                    convertedBuffer = resizedPass.data;
                    outputInfo = resizedPass.info;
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

            return res.status(400).json({
                success: false,
                message: "Image could not be decoded or converted. The file may be corrupted or use an unsupported codec."
            });
        }

        // Step 5: Smart Skip decision.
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

        // Step 6: Save the winning image to disk using a safe UUID filename.
        const uploadDirectory = path.join(__dirname, "../uploads/images");
        await fs.mkdir(uploadDirectory, { recursive: true });

        const fileName = `${crypto.randomUUID()}${fileExtension}`;
        outputPath = path.join(uploadDirectory, fileName);

        let finalSize;
        if (wasOptimized) {
            await fs.writeFile(outputPath, convertedBuffer);
            finalSize = convertedWebpSize;
        } else {
            // Smart Skip for already-WebP uploads: copy original file without re-encoding loss
            await fs.copyFile(req.file.path, outputPath);
            finalSize = originalSize;
        }

        convertedBuffer = null;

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
        convertedBuffer = null;
        if (req.file?.path) {
            await fs.unlink(req.file.path).catch(() => {});
        }
    }
});

// GET /api/images?page=1&limit=5 (Paginated list)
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

// Multer errors are handled here.
router.use((error, req, res, next) => {
    if (error instanceof multer.MulterError) {
        let message = error.message;
        if (error.code === "LIMIT_FILE_COUNT") {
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