const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const { ensureDir } = require('./fileHandler');

const FINGER_CONFIGS = [
    {
        position: 'LEFT_THUMB',
        label: 'Left Thumb',
        regex: /(left[_\s-]*thumb|thumb[_\s-]*left|\blt\b|^lt[_\s-])/i,
    },
    {
        position: 'LEFT_INDEX',
        label: 'Left Index',
        regex: /(left[_\s-]*index|index[_\s-]*left|\bli\b|^li[_\s-])/i,
    },
    {
        position: 'LEFT_MIDDLE',
        label: 'Left Middle',
        regex: /(left[_\s-]*middle|middle[_\s-]*left|\blm\b|^lm[_\s-])/i,
    },
    {
        position: 'RIGHT_THUMB',
        label: 'Right Thumb',
        regex: /(right[_\s-]*thumb|thumb[_\s-]*right|\brt\b|^rt[_\s-])/i,
    },
    {
        position: 'RIGHT_INDEX',
        label: 'Right Index',
        regex: /(right[_\s-]*index|index[_\s-]*right|\bri\b|^ri[_\s-])/i,
    },
];

/**
 * Resolve student folder name and batch name from an item's relative path.
 * Whatever folder holds the guy's fingers becomes the student label in place of UPSDM ID + Name.
 */
function resolveStudentAndBatch(item) {
    const normalized = String(item.relativePath || path.basename(item.input))
        .replace(/\\/g, '/')
        .replace(/^\/+/, '');
    const segments = normalized.split('/').filter(Boolean);
    const fileName = segments[segments.length - 1] || path.basename(item.input);
    let dirSegments = segments.slice(0, -1);

    // Handle optional original/enhanced wrapper folder inside a student's directory
    if (
        dirSegments.length >= 2 &&
        ['original', 'enhanced'].includes(dirSegments[dirSegments.length - 1].toLowerCase())
    ) {
        dirSegments = dirSegments.slice(0, -1);
    }

    let studentName;
    let batchName;
    let groupKey;

    if (dirSegments.length === 0) {
        studentName = item.fallbackLabel || path.parse(fileName).name;
        batchName = item.fallbackBatch || 'N/A';
        groupKey = `root::${batchName}::${studentName}`;
    } else if (dirSegments.length === 1) {
        studentName = dirSegments[0];
        batchName = item.fallbackBatch || 'N/A';
        groupKey = `${batchName}::${dirSegments[0]}`;
    } else {
        studentName = dirSegments[dirSegments.length - 1];
        batchName = dirSegments[dirSegments.length - 2];
        groupKey = `${item.fallbackBatch || ''}::${dirSegments.join('/')}`;
    }

    return {
        groupKey,
        studentName: studentName.trim() || 'Unknown',
        batchName: (batchName || 'N/A').trim(),
        fileName,
    };
}

/**
 * Group processed items into student rows.
 */
function groupItemsByStudent(items) {
    const groups = new Map();

    for (const item of items) {
        const { groupKey, studentName, batchName, fileName } = resolveStudentAndBatch(item);
        let group = groups.get(groupKey);
        if (!group) {
            group = {
                groupKey,
                studentName,
                batchName,
                files: [],
            };
            groups.set(groupKey, group);
        }
        group.files.push({
            fileName,
            imagePath: item.status === 'success' ? item.enhancedPath : null,
            status: item.status,
            error: item.error,
        });
    }

    const students = Array.from(groups.values());
    students.sort((a, b) => {
        const batchCmp = a.batchName.localeCompare(b.batchName, undefined, { numeric: true, sensitivity: 'base' });
        if (batchCmp !== 0) return batchCmp;
        return a.studentName.localeCompare(b.studentName, undefined, { numeric: true, sensitivity: 'base' });
    });

    for (const s of students) {
        s.files.sort((a, b) =>
            a.fileName.localeCompare(b.fileName, undefined, { numeric: true, sensitivity: 'base' })
        );
    }

    return students;
}

/**
 * Map a student's files onto 5-column rows.
 * Primary row uses finger position patterns first, then assigns remaining files left-to-right.
 * Extra files beyond 5 spill onto continuation rows so no image in the folder is dropped.
 */
function buildStudentRows(student) {
    const files = student.files;
    const primarySlots = new Array(5).fill(null);
    const unassigned = [];

    for (const f of files) {
        let matchedIdx = -1;
        for (let i = 0; i < FINGER_CONFIGS.length; i++) {
            if (!primarySlots[i] && FINGER_CONFIGS[i].regex.test(f.fileName)) {
                matchedIdx = i;
                break;
            }
        }
        if (matchedIdx !== -1) {
            primarySlots[matchedIdx] = { file: f, label: FINGER_CONFIGS[matchedIdx].label };
        } else {
            unassigned.push(f);
        }
    }

    for (let i = 0; i < 5; i++) {
        if (!primarySlots[i] && unassigned.length > 0) {
            const nextFile = unassigned.shift();
            primarySlots[i] = { file: nextFile, label: FINGER_CONFIGS[i].label };
        } else if (!primarySlots[i]) {
            primarySlots[i] = { file: null, label: FINGER_CONFIGS[i].label };
        }
    }

    const rows = [
        {
            isContinuation: false,
            slots: primarySlots,
        },
    ];

    // Any files beyond 5 get continuation rows of 5 slots
    while (unassigned.length > 0) {
        const chunk = unassigned.splice(0, 5);
        const extraSlots = new Array(5).fill(null).map((_, idx) => {
            const f = chunk[idx] || null;
            return {
                file: f,
                label: f ? path.parse(f.fileName).name : '',
            };
        });
        rows.push({
            isContinuation: true,
            slots: extraSlots,
        });
    }

    return rows;
}

/**
 * Render the report header and table column headers for a page.
 * Matches BioEnroll ExportService.renderPageHeader layout.
 */
function renderPageHeader(doc, pageNumber) {
    const leftMargin = 25;
    const pageWidth = 545;
    const headerY = 25;

    doc.fontSize(14).font('Helvetica-Bold').fillColor('#0f172a').text(
        'Student Verification Report',
        leftMargin,
        headerY,
        { width: pageWidth, align: 'center' }
    );

    doc.fontSize(8).font('Helvetica').fillColor('#64748b').text(
        `Generated on: ${new Date().toLocaleDateString('en-IN')} | Page ${pageNumber}`,
        leftMargin,
        headerY + 18,
        { width: pageWidth, align: 'center' }
    );

    const tableHeaderY = headerY + 32;
    const tableHeaderHeight = 20;

    doc.rect(leftMargin, tableHeaderY, pageWidth, tableHeaderHeight)
        .fillColor('#f1f5f9')
        .fill();

    doc.rect(leftMargin, tableHeaderY, pageWidth, tableHeaderHeight)
        .lineWidth(0.75)
        .strokeColor('#64748b')
        .stroke();

    const columns = [
        { title: 'S.R.', width: 25, align: 'center' },
        { title: 'Student Details', width: 120, align: 'left' },
        { title: 'Left Thumb', width: 80, align: 'center' },
        { title: 'Left Index', width: 80, align: 'center' },
        { title: 'Left Middle', width: 80, align: 'center' },
        { title: 'Right Thumb', width: 80, align: 'center' },
        { title: 'Right Index', width: 80, align: 'center' },
    ];

    let colX = leftMargin;
    columns.forEach((col, idx) => {
        doc.fontSize(8.5).font('Helvetica-Bold').fillColor('#1e293b').text(
            col.title,
            col.align === 'left' ? colX + 6 : colX,
            tableHeaderY + 5,
            { width: col.align === 'left' ? col.width - 12 : col.width, align: col.align }
        );

        if (idx < columns.length - 1) {
            colX += col.width;
            doc.moveTo(colX, tableHeaderY)
                .lineTo(colX, tableHeaderY + tableHeaderHeight)
                .strokeColor('#cbd5e1')
                .lineWidth(0.5)
                .stroke();
        }
    });

    return tableHeaderY + tableHeaderHeight;
}

/**
 * Render a single student row in the table grid.
 * Matches BioEnroll ExportService.renderStudentRow layout.
 */
function renderStudentRow(doc, student, rowSpec, rowY, rowHeight, srNumber) {
    const leftMargin = 25;
    const srWidth = 25;
    const detailsWidth = 120;
    const fingerWidth = 80;
    const totalWidth = srWidth + detailsWidth + fingerWidth * 5; // 545

    // Outer row rectangle
    doc.rect(leftMargin, rowY, totalWidth, rowHeight)
        .lineWidth(0.75)
        .strokeColor('#64748b')
        .stroke();

    // Column dividers
    const colPositions = [
        leftMargin + srWidth,
        leftMargin + srWidth + detailsWidth,
        leftMargin + srWidth + detailsWidth + fingerWidth * 1,
        leftMargin + srWidth + detailsWidth + fingerWidth * 2,
        leftMargin + srWidth + detailsWidth + fingerWidth * 3,
        leftMargin + srWidth + detailsWidth + fingerWidth * 4,
    ];

    colPositions.forEach((posX) => {
        doc.moveTo(posX, rowY)
            .lineTo(posX, rowY + rowHeight)
            .lineWidth(0.5)
            .strokeColor('#cbd5e1')
            .stroke();
    });

    // Column 1: S.R.
    doc.fontSize(8.5).font('Helvetica-Bold').fillColor('#334155').text(
        rowSpec.isContinuation ? '' : String(srNumber),
        leftMargin,
        rowY + 36,
        { width: srWidth, align: 'center' }
    );

    // Column 2: Student Details (folder name in place of UPSDM ID + Name)
    const cellX = leftMargin + srWidth;
    const detailsTextWidth = detailsWidth - 12;
    const displayName = rowSpec.isContinuation
        ? `${student.studentName} (cont.)`
        : student.studentName;

    doc.fontSize(8.5).font('Helvetica-Bold').fillColor('#0f172a');
    const rawNameHeight = doc.heightOfString(displayName, { width: detailsTextWidth });
    const maxNameHeight = 44;
    const effectiveNameHeight = Math.min(rawNameHeight, maxNameHeight);
    const isMultiLine = effectiveNameHeight > 13;
    const nameY = isMultiLine ? (effectiveNameHeight > 24 ? rowY + 6 : rowY + 8) : rowY + 12;

    doc.text(
        displayName,
        cellX + 6,
        nameY,
        rawNameHeight > maxNameHeight
            ? { width: detailsTextWidth, height: maxNameHeight, ellipsis: true }
            : { width: detailsTextWidth }
    );

    const batchY = isMultiLine ? Math.min(nameY + effectiveNameHeight + 4, rowY + 54) : rowY + 34;
    doc.fontSize(8).font('Helvetica-Bold').fillColor('#475569').text(
        `Batch: ${student.batchName || 'N/A'}`,
        cellX + 6,
        batchY,
        { width: detailsTextWidth, height: 14, ellipsis: true }
    );

    const metaY = isMultiLine ? Math.min(batchY + 14, rowY + 68) : rowY + 54;
    doc.fontSize(8).font('Helvetica').fillColor('#475569').text(
        `Fingers: ${student.files.length}`,
        cellX + 6,
        metaY,
        { width: detailsTextWidth, height: 14, ellipsis: true }
    );

    // Columns 3-7: Fingerprints
    for (let j = 0; j < 5; j++) {
        const slot = rowSpec.slots[j];
        const fingerCellX = leftMargin + srWidth + detailsWidth + j * fingerWidth;
        let hasImage = false;

        if (slot && slot.file && slot.file.imagePath && fs.existsSync(slot.file.imagePath)) {
            try {
                doc.image(slot.file.imagePath, fingerCellX + 6, rowY + 4, {
                    fit: [68, 60],
                    align: 'center',
                    valign: 'center',
                });
                hasImage = true;
            } catch {
                hasImage = false;
            }
        }

        if (!hasImage && (!rowSpec.isContinuation || (slot && slot.file))) {
            doc.rect(fingerCellX + 10, rowY + 8, 60, 52)
                .lineWidth(0.5)
                .strokeColor('#e2e8f0')
                .stroke();

            doc.fontSize(7.5).font('Helvetica').fillColor('#94a3b8').text(
                'No Image',
                fingerCellX,
                rowY + 28,
                { width: fingerWidth, align: 'center' }
            );
        }

        if (slot && slot.label) {
            doc.fontSize(7).font('Helvetica').fillColor('#64748b').text(
                slot.label,
                fingerCellX + 2,
                rowY + 68,
                { width: fingerWidth - 4, height: 12, ellipsis: true, align: 'center' }
            );
        }
    }
}

/**
 * Generate a BioEnroll-style Student Verification Report PDF from processed fingerprint items.
 * @param {Array} items - Processed items with { input, enhancedPath, relativePath, fallbackLabel, fallbackBatch, status, error }
 * @param {string} outputPdfPath - Destination .pdf path
 * @returns {Promise<{ pdfPath: string, studentCount: number, rowCount: number }>}
 */
async function generatePdfReport(items, outputPdfPath) {
    await ensureDir(path.dirname(outputPdfPath));

    const students = groupItemsByStudent(items);

    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({
            size: 'A4',
            margin: 25,
            bufferPages: true,
        });

        const chunks = [];
        doc.on('data', (chunk) => chunks.push(chunk));
        doc.on('error', reject);
        doc.on('end', async () => {
            try {
                const buffer = Buffer.concat(chunks);
                await fs.promises.writeFile(outputPdfPath, buffer);
                resolve({
                    pdfPath: outputPdfPath,
                    studentCount: students.length,
                    rowCount,
                });
            } catch (err) {
                reject(err);
            }
        });

        let rowCount = 0;

        try {
            if (students.length === 0) {
                doc.fontSize(16).font('Helvetica-Bold').text('Student Verification Report', {
                    align: 'center',
                });
                doc.moveDown(2);
                doc.fontSize(12).font('Helvetica').text('No student records found matching the selection.', {
                    align: 'center',
                });
            } else {
                let pageNumber = 1;
                let currentY = renderPageHeader(doc, pageNumber);
                const rowHeight = 85;
                const pageBottom = doc.page.height - doc.page.margins.bottom; // 816.89

                for (let i = 0; i < students.length; i++) {
                    const student = students[i];
                    const studentRows = buildStudentRows(student);

                    for (const rowSpec of studentRows) {
                        if (currentY + rowHeight > pageBottom) {
                            doc.addPage();
                            pageNumber++;
                            currentY = renderPageHeader(doc, pageNumber);
                        }

                        renderStudentRow(doc, student, rowSpec, currentY, rowHeight, i + 1);
                        currentY += rowHeight;
                        rowCount++;
                    }
                }
            }

            doc.end();
        } catch (err) {
            reject(err);
        }
    });
}

module.exports = {
    generatePdfReport,
    groupItemsByStudent,
    resolveStudentAndBatch,
    buildStudentRows,
};

