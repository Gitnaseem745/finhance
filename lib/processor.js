const fs = require('fs').promises;
const path = require('path');
const { findImages, findImagesAndZips, extractZip, cleanupTemp, ensureDir } = require('./fileHandler');
const { executePythonRunner } = require('./pythonRunner');
const { generatePdfReport } = require('./pdfGenerator');

const SUPPORTED_FORMATS = new Set(['png', 'jpg', 'pdf']);

/**
 * Main API function to enhance fingerprint images
 * @param {string|string[]} inputPath - File, folder, zip path, or array of paths
 * @param {object} options
 * @param {string} [options.outputDir] - Target directory (or .pdf file path when format is "pdf")
 * @param {boolean} [options.recursive] - Whether to recurse into subdirectories (default: false)
 * @param {string} [options.format] - Output format: "png", "jpg", or "pdf" (default: "png")
 * @param {boolean} [options.cleanup] - Whether to clean up temp files if from a zip or pdf staging (default: true)
 * @param {boolean} [options.flipOnly] - If true, ONLY flips the images without enhancing (default: false)
 * @param {boolean} [options.flip] - If true, flips images during enhancement. Ignored if flipOnly is true (default: false)
 * @param {string} [options.res] - Target resolution to upscale (1080p, 2k, 4k)
 */
async function enhance(inputPath, options = {}) {
    const inputList = (Array.isArray(inputPath) ? inputPath : [inputPath]).map(p => path.resolve(p));

    const rawFormat = String(options.format ?? 'png').toLowerCase();
    const normalizedFormat = rawFormat === 'jpeg' ? 'jpg' : rawFormat;
    if (!SUPPORTED_FORMATS.has(normalizedFormat)) {
        throw new Error(`Unsupported format "${options.format}". Supported formats: png, jpg, pdf`);
    }

    const config = {
        outputDir: options.outputDir ? path.resolve(options.outputDir) : null,
        recursive: options.recursive ?? false,
        format: normalizedFormat,
        cleanup: options.cleanup ?? true,
        flipOnly: options.flipOnly ?? false,
        flip: options.flip ?? false,
        res: options.res || null,
    };

    const isPdf = config.format === 'pdf';
    const tempDirsToCleanup = [];
    const collectedItems = [];
    let defaultBaseDir = null;

    try {
        for (const rootInput of inputList) {
            const stat = await fs.stat(rootInput);

            if (stat.isFile()) {
                if (!defaultBaseDir) defaultBaseDir = path.dirname(rootInput);
                const ext = path.extname(rootInput).toLowerCase();
                if (ext === '.zip') {
                    const zipBase = path.basename(rootInput, ext);
                    const extractionTempPath = await extractZip(rootInput);
                    tempDirsToCleanup.push(extractionTempPath);
                    const imgs = await findImages(extractionTempPath);
                    for (const img of imgs) {
                        const rel = path.relative(extractionTempPath, img);
                        collectedItems.push({
                            filePath: img,
                            relativePath: rel,
                            outputRelativePath: inputList.length > 1 ? path.join(zipBase, rel) : rel,
                            fallbackLabel: zipBase,
                            fallbackBatch: zipBase,
                        });
                    }
                } else {
                    const fileName = path.basename(rootInput);
                    const parentName = path.basename(path.dirname(rootInput));
                    collectedItems.push({
                        filePath: rootInput,
                        relativePath: fileName,
                        outputRelativePath: fileName,
                        fallbackLabel: parentName || path.parse(fileName).name,
                        fallbackBatch: 'N/A',
                    });
                }
            } else if (stat.isDirectory()) {
                if (!defaultBaseDir) defaultBaseDir = rootInput;

                if (isPdf) {
                    const { images, zips } = await findImagesAndZips(rootInput, true);
                    const rootDirName = path.basename(rootInput);

                    for (const img of images) {
                        const rel = path.relative(rootInput, img);
                        collectedItems.push({
                            filePath: img,
                            relativePath: rel,
                            outputRelativePath: rel,
                            fallbackLabel: rootDirName,
                            fallbackBatch: 'N/A',
                        });
                    }

                    for (const zipFile of zips) {
                        const zipBase = path.basename(zipFile, path.extname(zipFile));
                        const zipRelDir = path.relative(rootInput, path.dirname(zipFile));
                        const parentFolderName = zipRelDir
                            ? zipRelDir.split(path.sep).filter(Boolean).pop()
                            : rootDirName;
                        const extractionTempPath = await extractZip(zipFile);
                        tempDirsToCleanup.push(extractionTempPath);
                        const zipImgs = await findImages(extractionTempPath);
                        for (const img of zipImgs) {
                            const rel = path.relative(extractionTempPath, img);
                            const relHasSubdir = rel.includes(path.sep) || rel.includes('/');
                            collectedItems.push({
                                filePath: img,
                                relativePath: rel,
                                outputRelativePath: path.join(zipRelDir, zipBase, rel),
                                fallbackLabel: zipBase,
                                fallbackBatch: relHasSubdir ? zipBase : (parentFolderName || 'N/A'),
                            });
                        }
                    }
                } else {
                    let dirImages = [];
                    if (config.recursive) {
                        dirImages = await findImages(rootInput);
                    } else {
                        const tempResults = await findImages(rootInput);
                        dirImages = tempResults.filter(f => path.dirname(f) === rootInput);
                    }
                    for (const img of dirImages) {
                        const rel = path.relative(rootInput, img);
                        collectedItems.push({
                            filePath: img,
                            relativePath: rel,
                            outputRelativePath: inputList.length > 1 ? path.join(path.basename(rootInput), rel) : rel,
                            fallbackLabel: path.basename(rootInput),
                            fallbackBatch: 'N/A',
                        });
                    }
                }
            } else {
                throw new Error(`Invalid input type for ${rootInput}`);
            }
        }

        if (collectedItems.length === 0) {
            console.log("No valid images found to process.");
            return [];
        }

        if (isPdf) {
            let pdfOutputPath;
            let destinationRoot;

            if (config.outputDir && config.outputDir.toLowerCase().endsWith('.pdf')) {
                pdfOutputPath = config.outputDir;
                destinationRoot = path.dirname(pdfOutputPath);
            } else {
                destinationRoot = config.outputDir || path.join(defaultBaseDir, 'finhance_output');
                const pdfBaseName = inputList.length === 1
                    ? `${path.parse(inputList[0]).name}_finhanced.pdf`
                    : 'finhance_report.pdf';
                pdfOutputPath = path.join(destinationRoot, pdfBaseName);
            }

            await ensureDir(destinationRoot);

            const pdfStageDir = path.join(
                process.cwd(),
                'temp',
                `finhance_pdf_stage_${Date.now()}_${Math.floor(Math.random() * 1000)}`
            );
            await ensureDir(pdfStageDir);
            tempDirsToCleanup.push(pdfStageDir);

            const jobs = collectedItems.map((item, idx) => ({
                input: item.filePath,
                output: path.join(pdfStageDir, `${String(idx).padStart(6, '0')}.png`),
                flip_only: config.flipOnly,
                flip: config.flip,
                res: config.res,
            }));

            const pyResults = await executePythonRunner(jobs, options.onProgress);

            const pdfItems = collectedItems.map((item, idx) => {
                const res = pyResults[idx] || { status: 'error', error: 'Missing runner result', input: item.filePath };
                return {
                    input: item.filePath,
                    relativePath: item.relativePath,
                    fallbackLabel: item.fallbackLabel,
                    fallbackBatch: item.fallbackBatch,
                    enhancedPath: res.status === 'success' ? res.output : null,
                    status: res.status,
                    error: res.error,
                };
            });

            await generatePdfReport(pdfItems, pdfOutputPath);

            const finalResults = pyResults.map((res) => ({
                ...res,
                output: res.status === 'success' ? pdfOutputPath : res.output,
                pdf: pdfOutputPath,
            }));
            finalResults.pdfPath = pdfOutputPath;
            return finalResults;
        }

        // Standard image output mode (png / jpg)
        const destinationRoot = config.outputDir || path.join(defaultBaseDir, 'finhance_output');
        await ensureDir(destinationRoot);

        const jobs = collectedItems.map(item => {
            const parsed = path.parse(item.outputRelativePath);
            const outExt = `.${config.format}`;
            const outName = `${parsed.name}_finhanced${outExt}`;
            const targetPath = path.join(destinationRoot, parsed.dir, outName);

            return {
                input: item.filePath,
                output: targetPath,
                flip_only: config.flipOnly,
                flip: config.flip,
                res: config.res,
            };
        });

        return await executePythonRunner(jobs, options.onProgress);
    } catch (e) {
        throw new Error(`finhance failed: ${e.message}`);
    } finally {
        if (config.cleanup) {
            for (const tempDir of tempDirsToCleanup) {
                await cleanupTemp(tempDir);
            }
        }
    }
}

module.exports = {
    enhance,
};
