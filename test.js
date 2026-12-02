const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { enhance } = require('./index');
const { groupItemsByStudent, buildStudentRows } = require('./lib/pdfGenerator');
const AdmZip = require('adm-zip');

// Small valid base64 1x1 black png image
const tinyPngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const realDibPath = path.join(__dirname, 'L2.dib');
const testDir = path.join(__dirname, 'test_mock_data');
const outDir = path.join(__dirname, 'test_output');

async function setup() {
    await fs.mkdir(testDir, { recursive: true });
    await fs.mkdir(outDir, { recursive: true });

    const imgBuffer = Buffer.from(tinyPngBase64, 'base64');
    const dibBuffer = await fs.readFile(realDibPath);

    // Create single file
    await fs.writeFile(path.join(testDir, 'single.png'), imgBuffer);

    // Create folder structure
    const nestedDir = path.join(testDir, 'nested_folder');
    await fs.mkdir(nestedDir, { recursive: true });
    await fs.writeFile(path.join(nestedDir, 'nested1.png'), imgBuffer);
    await fs.writeFile(path.join(nestedDir, 'nested2.png'), imgBuffer);

    // Create zip archive for standard test
    const zip = new AdmZip();
    zip.addFile('archive1.png', imgBuffer);
    zip.addFile('subfolder/archive2.png', imgBuffer);
    zip.writeZip(path.join(testDir, 'archive.zip'));

    // Create student ZIP for PDF export test (mixed named fingers + arbitrary filenames)
    const studentsZip = new AdmZip();
    studentsZip.addFile('Rahul Kumar (UPSDM101)/left_thumb.dib', dibBuffer);
    studentsZip.addFile('Rahul Kumar (UPSDM101)/right_index.dib', dibBuffer);
    studentsZip.addFile('Priya Verma_102/scan_01.dib', dibBuffer);
    studentsZip.addFile('Priya Verma_102/scan_02.dib', dibBuffer);
    studentsZip.addFile('Priya Verma_102/scan_03.dib', dibBuffer);
    studentsZip.writeZip(path.join(testDir, 'students_pdf.zip'));

    // Create folder containing multiple ZIPs (including batch subfolder & >5 images overflow)
    const multiZipDir = path.join(testDir, 'multi_zips');
    const batchADir = path.join(multiZipDir, 'BATCH_A');
    await fs.mkdir(batchADir, { recursive: true });

    const amitZip = new AdmZip();
    amitZip.addFile('1.dib', dibBuffer);
    amitZip.addFile('2.dib', dibBuffer);
    amitZip.writeZip(path.join(batchADir, 'Amit_001.zip'));

    const batchBZip = new AdmZip();
    for (let i = 1; i <= 6; i++) {
        batchBZip.addFile(`Sita (002)/finger_${i}.dib`, dibBuffer);
    }
    batchBZip.writeZip(path.join(multiZipDir, 'BATCH_B.zip'));
}

async function cleanup() {
    await fs.rm(testDir, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
}

async function assertResults(results, expectedCount) {
    if (results.length !== expectedCount) {
        throw new Error(`Expected ${expectedCount} results, got ${results.length}. Results: ${JSON.stringify(results)}`);
    }
    for (const r of results) {
        if (r.status !== 'success') {
            if (r.error && r.error.includes("Image standard deviation is 0")) {
                continue; // Expected from 1x1 black pixel mock image
            }
            throw new Error(`Expected success but got pipeline error: ${r.error}`);
        }
    }
}

async function assertValidPdf(pdfPath) {
    const buf = await fs.readFile(pdfPath);
    if (!buf.subarray(0, 5).toString('ascii').startsWith('%PDF-')) {
        throw new Error(`File is not a valid PDF: ${pdfPath}`);
    }
    if (buf.length < 1000) {
        throw new Error(`Generated PDF unexpectedly small (${buf.length} bytes): ${pdfPath}`);
    }
}

async function runTests() {
    console.log("Setting up mock data...");
    await setup();

    try {
        console.log("\n--- Testing Scenario 1: Single file enhancement ---");
        let res = await enhance(path.join(testDir, 'single.png'), { outputDir: outDir });
        await assertResults(res, 1);
        console.log("Passed");

        console.log("\n--- Testing Scenario 2: Folder enhancement (non-recursive) ---");
        res = await enhance(testDir, { outputDir: outDir, recursive: false });
        await assertResults(res, 1);
        console.log("Passed");

        console.log("\n--- Testing Scenario 3: Folder enhancement (recursive) ---");
        res = await enhance(testDir, { outputDir: outDir, recursive: true });
        await assertResults(res, 3);
        console.log("Passed");

        console.log("\n--- Testing Scenario 4: Flip-only flag ---");
        res = await enhance(path.join(testDir, 'single.png'), { outputDir: outDir, flipOnly: true });
        await assertResults(res, 1);
        console.log("Passed");

        console.log("\n--- Testing Scenario 5: Enhance + Flip flag ---");
        res = await enhance(path.join(testDir, 'nested_folder'), { outputDir: outDir, recursive: true, flip: true });
        await assertResults(res, 2);
        console.log("Passed");

        console.log("\n--- Testing Scenario 6: Zip Archive ---");
        res = await enhance(path.join(testDir, 'archive.zip'), { outputDir: outDir });
        await assertResults(res, 2);
        console.log("Passed");

        console.log("\n--- Testing Scenario 7: Student ZIP to PDF (--format pdf) ---");
        const pdfOutDir = path.join(outDir, 'pdf_out');
        res = await enhance(path.join(testDir, 'students_pdf.zip'), { outputDir: pdfOutDir, format: 'pdf' });
        await assertResults(res, 5);
        const expectedPdf = path.join(pdfOutDir, 'students_pdf_finhanced.pdf');
        if (res.pdfPath !== expectedPdf) {
            throw new Error(`Expected pdfPath ${expectedPdf}, got ${res.pdfPath}`);
        }
        await assertValidPdf(expectedPdf);
        console.log("Passed");

        console.log("\n--- Testing Scenario 8: Multi-ZIP directory to PDF & grouping logic ---");
        const multiPdfOut = path.join(outDir, 'multi_report.pdf');
        res = await enhance(path.join(testDir, 'multi_zips'), { outputDir: multiPdfOut, format: 'pdf' });
        await assertResults(res, 8);
        await assertValidPdf(multiPdfOut);

        const grouped = groupItemsByStudent([
            { input: 'a/lt.png', relativePath: 'Rahul (UPSDM1)/lt.png', fallbackBatch: 'Batch1', status: 'success', enhancedPath: 'x.png' },
            { input: 'a/x.png', relativePath: 'Rahul (UPSDM1)/arbitrary_name.dib', fallbackBatch: 'Batch1', status: 'success', enhancedPath: 'y.png' },
            { input: 'b/1.png', relativePath: '1.png', fallbackLabel: 'Amit_001', fallbackBatch: 'BATCH_A', status: 'success', enhancedPath: 'z.png' },
        ]);
        if (grouped.length !== 2 || grouped[0].studentName !== 'Amit_001' || grouped[1].studentName !== 'Rahul (UPSDM1)') {
            throw new Error(`Unexpected student grouping: ${JSON.stringify(grouped)}`);
        }
        const rows = buildStudentRows(grouped[1]);
        if (rows[0].slots[0].file.fileName !== 'lt.png' || rows[0].slots[1].file.fileName !== 'arbitrary_name.dib') {
            throw new Error(`Unexpected slot mapping: ${JSON.stringify(rows)}`);
        }
        console.log("Passed");

        console.log("\n--- Testing Scenario 9: CLI --format pdf ---");
        const cliPdfOut = path.join(outDir, 'cli_report.pdf');
        execFileSync('node', [
            path.join(__dirname, 'bin', 'finhance.js'),
            path.join(testDir, 'students_pdf.zip'),
            '--format', 'pdf',
            '--output', cliPdfOut,
        ], { stdio: 'pipe' });
        if (!fsSync.existsSync(cliPdfOut)) {
            throw new Error(`CLI failed to produce PDF at ${cliPdfOut}`);
        }
        await assertValidPdf(cliPdfOut);
        console.log("Passed");

        console.log("\nAll Scenarios Passed Successfully!");
    } catch (e) {
        console.error("\nTest Failed:");
        console.error(e);
        process.exitCode = 1;
    } finally {
        console.log("\nCleaning up mock data...");
        await cleanup();
    }
}

runTests();
