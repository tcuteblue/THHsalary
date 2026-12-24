/**
 * 中油薪津表 PWA - GAS 後端
 * 版本：3.6.0（後端排程佇列解析、取消強制抽樣、年度範圍調整為民國97～115年）
 * 固定時區：Asia/Taipei（UTC+8）
 *
 * 核心設計：
 * - PDF 來源資料夾：指定根資料夾，底下依「97年……」年度資料夾存放 PDF。
 * - PDF 命名：支援西元 YYYYMM01／02 及民國 YYY(Y)MM01／02 中油薪津表.pdf。
 * - 以 Google Drive fileId 判斷是否已處理；所有既有紀錄（包含 parse_failed）均不進入批次，自動流程絕不重試舊失敗檔。
 * - 所有資料（民國 97 年 01 月起）集中在同一份「中油薪津表資料.json」。
 * - 前端先將解析結果存入 IndexedDB，再呼叫 cloudBackup；雲端以 fileId 合併，避免互相覆蓋。
 * - 不使用 API Key、不設前端使用者登入或應用程式層操作權限；API 請求直接呼叫 doPost。
 * - 本網頁應用程式若部署為「以我執行／任何人皆可存取」，任何取得 /exec 網址的人都能呼叫 GAS。
 * - 本檔只負責 GAS；本機 IndexedDB JSON 匯出／匯入由前端 index.html 負責。
 */

var APP_CONFIG = Object.freeze({
  APP_NAME: '宏和薪津表',
  VERSION: '3.7.0',
  TIMEZONE: 'Asia/Taipei',
  PDF_ROOT_FOLDER_ID: '1CyJB9eNF2qEaweMMZXlB8HgLwxVMKixo',
  JSON_FOLDER_ID: '1V3JnGg6Q7KYfRIY1Jd_P9noVz50sESUw',
  MASTER_JSON_FILE_NAME: '中油薪津表資料.json',
  START_ROC_YEAR: 97,
  START_MONTH: 1,
  DEFAULT_BATCH_SIZE: 2,
  MAX_BATCH_SIZE: 3,
  SCHEMA_VERSION: 2
});

var GOOGLE_DOCS_MIME = 'application/vnd.google-apps.document';
var PDF_MIME = 'application/pdf';
var JSON_MIME = 'application/json';
var PDF_QUEUE_FILE_NAME = '宏和薪津表_PDF解析佇列.json';
var PDF_QUEUE_MAX_RUNTIME_MS = 210000; // 3分30秒，為 GAS 單次6分鐘上限保留餘裕
var PDF_QUEUE_MAX_CONSECUTIVE_CONVERSION_FAILURES = 3;

// -----------------------------------------------------------------------------
// Web App 入口：不使用 API Key、不設應用程式層登入或操作權限
// -----------------------------------------------------------------------------

/**
 * GET 僅提供健康檢查資訊。
 * 例：https://script.google.com/macros/s/部署ID/exec
 */
function doGet(e) {
  return jsonOutput_({
    ok: true,
    app: APP_CONFIG.APP_NAME,
    version: APP_CONFIG.VERSION,
    timezone: APP_CONFIG.TIMEZONE,
    startFrom: '民國97年01月',
    timestampTaipei: nowTaipei_(),
    message: '宏和薪津表 GAS 後端已啟動（無 API Key）。'
  });
}

/**
 * 前端 POST 格式：
 * { "action": "ping", "payload": {} }
 * 不需要 apiKey。前端請使用 Content-Type: text/plain;charset=UTF-8，
 * 並設定 redirect: 'follow'，以避免不必要的 CORS preflight。
 *
 * 注意：本網頁應用程式若部署為「以我執行／任何人皆可存取」，
 * 任何取得 /exec 網址的人都能以部署者權限呼叫下列功能。
 */
function doPost(e) {
  try {
    var raw = e && e.postData && e.postData.contents ? e.postData.contents : '';
    if (!raw) return jsonOutput_(apiError_('EMPTY_BODY', '沒有收到請求內容。'));

    var request;
    try {
      request = JSON.parse(raw);
    } catch (parseError) {
      return jsonOutput_(apiError_('INVALID_JSON', '請求內容不是有效的 JSON。'));
    }

    var action = String(request.action || '').trim();
    var payload = request.payload && typeof request.payload === 'object' ? request.payload : {};
    if (!action) return jsonOutput_(apiError_('MISSING_ACTION', '缺少 action。'));

    var result = dispatchAction_(action, payload);
    return jsonOutput_({
      ok: true,
      action: action,
      result: result,
      timestampTaipei: nowTaipei_()
    });
  } catch (err) {
    console.error(err && err.stack ? err.stack : err);
    return jsonOutput_(apiError_('SERVER_ERROR', err && err.message ? err.message : String(err)));
  }
}

/** 第一次設定：執行一次，授權此 GAS 專案存取指定 Drive／Docs。 */
function setupProject() {
  var pdfFolder = DriveApp.getFolderById(APP_CONFIG.PDF_ROOT_FOLDER_ID);
  var jsonFolder = DriveApp.getFolderById(APP_CONFIG.JSON_FOLDER_ID);

  Logger.log('宏和薪津表 GAS 設定完成（不使用 API Key）。');
  Logger.log('PDF 根資料夾：%s（%s）', pdfFolder.getName(), pdfFolder.getId());
  Logger.log('JSON 備份資料夾：%s（%s）', jsonFolder.getName(), jsonFolder.getId());
  Logger.log('主 JSON 檔名：%s', APP_CONFIG.MASTER_JSON_FILE_NAME);
  Logger.log('時區：%s', APP_CONFIG.TIMEZONE);
  Logger.log('應用程式層 API Key／登入驗證：未啟用。');

  return {
    ok: true,
    pdfFolderName: pdfFolder.getName(),
    jsonFolderName: jsonFolder.getName(),
    masterJsonFileName: APP_CONFIG.MASTER_JSON_FILE_NAME,
    timezone: APP_CONFIG.TIMEZONE,
    authentication: 'none'
  };
}

function dispatchAction_(action, payload) {
  switch (action) {
    case 'ping': return ping_();
    case 'setupStatus': return setupStatus_();
    case 'listYears': return listYearFolders_();
    case 'listPdfs': return listPdfs_(payload.yearRoc || payload.year);
    case 'getMasterMeta': return getMasterMeta_();
    case 'getMaster': return getMaster_();
    case 'cloudRestore': return getMaster_();
    case 'cloudBackup': return cloudBackup_(payload);
    case 'listCloudBackups': return listCloudBackups_();
    case 'scanNewPdfs': return scanNewPdfs_(payload);
    case 'pdfDiagnostics': return pdfDiagnostics_(payload);
    case 'syncPdfsBatch': return syncPdfsBatch_(payload); // 舊版相容，新的批次流程改由後端佇列執行
    case 'startPdfQueue': return startPdfQueue_(payload);
    case 'getPdfQueueStatus': return getPdfQueueStatus_();
    case 'resumePdfQueue': return resumePdfQueue_();
    case 'retryFailedPdf': return retryFailedPdf_(payload);
    case 'getPdfLink': return getPdfLink_(payload);
    default: throw new Error('未知的 action：' + action);
  }
}

function testFolderAccess() {
  var pdf = DriveApp.getFolderById(APP_CONFIG.PDF_ROOT_FOLDER_ID);
  var json = DriveApp.getFolderById(APP_CONFIG.JSON_FOLDER_ID);
  Logger.log('PDF 根資料夾：%s', pdf.getName());
  Logger.log('JSON 備份資料夾：%s', json.getName());
  Logger.log('GAS 專案時區：%s', Session.getScriptTimeZone());
  if (Session.getScriptTimeZone() !== APP_CONFIG.TIMEZONE) {
    throw new Error('GAS 專案時區不符，請在 appsscript.json 設定 Asia/Taipei。');
  }
  return true;
}

/** 從 Apps Script 編輯器手動執行一次，確認 Advanced Drive v3 與 Docs 授權。 */
function authorizePdfOcrAccess() {
  // 先確認 Advanced Drive v3，再實際觸發 Docs 權限；測試文件會立即移至垃圾桶。
  var response = Drive.Files.list({ pageSize: 1, fields: 'files(id,name)' });
  if (!response || !Array.isArray(response.files)) {
    throw new Error('Drive API v3 授權檢查未取得有效回應。');
  }
  var tempDoc = null;
  try {
    tempDoc = DocumentApp.create('_TEMP_OCR_AUTH_CHECK_' + Utilities.getUuid());
    DocumentApp.openById(tempDoc.getId()).getBody().getText();
  } finally {
    if (tempDoc) {
      try { DriveApp.getFileById(tempDoc.getId()).setTrashed(true); }
      catch (cleanupError) { console.warn('授權測試文件未能移至垃圾桶：' + cleanupError.message); }
    }
  }
  Logger.log('Drive API v3 與 Google Docs 授權檢查成功。');
  return { ok: true, apiVersion: 'v3', docsAuthorized: true, checkedAtTaipei: nowTaipei_() };
}

function ping_() {
  var dateParts = taipeiDateParts_();
  return {
    app: APP_CONFIG.APP_NAME,
    version: APP_CONFIG.VERSION,
    timezone: APP_CONFIG.TIMEZONE,
    serverTimeTaipei: nowTaipei_(),
    taipeiDate: dateParts.date,
    taipeiDay: dateParts.day,
    autoCheckStartsOnDay: 10,
    startFrom: '民國97年01月'
  };
}

function setupStatus_() {
  var meta = getMasterMeta_();
  var yearFolderStatus = listYearFolders_();
  return {
    timezone: APP_CONFIG.TIMEZONE,
    pdfRootFolderId: APP_CONFIG.PDF_ROOT_FOLDER_ID,
    jsonFolderId: APP_CONFIG.JSON_FOLDER_ID,
    masterJsonFileName: APP_CONFIG.MASTER_JSON_FILE_NAME,
    authentication: 'none',
    yearFolderStatus: yearFolderStatus,
    master: meta
  };
}

// -----------------------------------------------------------------------------
// 年度資料夾與 PDF 掃描
// -----------------------------------------------------------------------------

/**
 * 年度根資料夾第一層應放置民國97年起至台灣當年度的年度資料夾。
 * 未來新增年度資料夾時會自動納入；缺少年度會明確回報，不默默退回目前年度。
 */
function getDriveItemMeta_(fileId) {
  return Drive.Files.get(fileId, {
    fields: 'id,name,mimeType,driveId,parents,webViewLink,modifiedTime,size',
    supportsAllDrives: true
  });
}

/** 依父資料夾逐頁列出所有直接子項目，不先限制 MIME 類型。 */
function listDirectDriveChildren_(folderId, folderMeta) {
  var parent = folderMeta || getDriveItemMeta_(folderId);
  if (parent.mimeType !== 'application/vnd.google-apps.folder') {
    throw new Error('指定項目不是資料夾：' + (parent.name || folderId));
  }
  var q = "'" + folderId + "' in parents and trashed = false";
  var pageToken = null;
  var pages = 0;
  var files = [];
  var seenTokens = {};
  var incompleteSearch = false;
  do {
    var options = {
      q: q,
      pageSize: 1000,
      fields: 'nextPageToken,incompleteSearch,files(id,name,mimeType,modifiedTime,size,md5Checksum,webViewLink,parents,driveId)',
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      corpora: parent.driveId ? 'drive' : 'user'
    };
    if (parent.driveId) options.driveId = parent.driveId;
    if (pageToken) options.pageToken = pageToken;
    var response = Drive.Files.list(options);
    pages++;
    if (response.incompleteSearch === true) incompleteSearch = true;
    (response.files || []).forEach(function(file) { files.push(file); });
    var next = response.nextPageToken || null;
    if (next && seenTokens[next]) throw new Error('Drive API 回傳重複的分頁 token，停止掃描以避免重複或漏讀。');
    if (next) seenTokens[next] = true;
    pageToken = next;
  } while (pageToken);
  if (incompleteSearch) {
    var incompleteError = new Error('Drive API 回報 incompleteSearch=true，搜尋結果不完整；本資料夾不會視為讀取成功。');
    incompleteError.code = 'INCOMPLETE_SEARCH';
    incompleteError.pageCount = pages;
    throw incompleteError;
  }
  return { parent: parent, files: files, pageCount: pages, incompleteSearch: incompleteSearch, query: q, corpus: parent.driveId ? 'drive' : 'user' };
}

function listYearFolders_() {
  var rootMeta = getDriveItemMeta_(APP_CONFIG.PDF_ROOT_FOLDER_ID);
  if (rootMeta.mimeType !== 'application/vnd.google-apps.folder') throw new Error('PDF 根資料夾 ID 並非資料夾。');
  var rootInventory = listDirectDriveChildren_(APP_CONFIG.PDF_ROOT_FOLDER_ID, rootMeta);
  var years = [];
  var seenYears = {};
  var duplicateYearFolders = [];
  rootInventory.files.forEach(function(item) {
    if (item.mimeType !== 'application/vnd.google-apps.folder') return;
    var match = String(item.name || '').match(/^(\d{2,3})年$/);
    if (!match) return;
    var yearRoc = Number(match[1]);
    if (yearRoc < APP_CONFIG.START_ROC_YEAR) return;
    if (seenYears[yearRoc]) duplicateYearFolders.push({ yearRoc: yearRoc, folderName: item.name, folderId: item.id });
    seenYears[yearRoc] = true;
    years.push({
      yearRoc: yearRoc,
      yearAD: yearRoc + 1911,
      folderName: item.name,
      folderId: item.id,
      driveId: item.driveId || rootMeta.driveId || ''
    });
  });
  years.sort(function(a, b) { return a.yearRoc - b.yearRoc; });

  var currentRocYear = Number(Utilities.formatDate(new Date(), APP_CONFIG.TIMEZONE, 'yyyy')) - 1911;
  var highestFound = years.length ? years[years.length - 1].yearRoc : APP_CONFIG.START_ROC_YEAR;
  var expectedEnd = Math.max(currentRocYear, highestFound);
  var expectedYears = [];
  var missingYears = [];
  for (var y = APP_CONFIG.START_ROC_YEAR; y <= expectedEnd; y++) {
    expectedYears.push(y);
    if (!seenYears[y]) missingYears.push(y);
  }
  return {
    rootFolderName: rootMeta.name,
    rootFolderId: rootMeta.id,
    rootDriveId: rootMeta.driveId || '',
    rootItemCount: rootInventory.files.length,
    rootDirectPdfCount: rootInventory.files.filter(isPdfDriveFile_).length,
    rootDirectPdfFiles: rootInventory.files.filter(isPdfDriveFile_).map(function(file) { return { fileId: file.id, fileName: file.name || '', mimeType: file.mimeType || '', sizeBytes: Number(file.size || 0) }; }),
    rootPageCount: rootInventory.pageCount,
    rootCorpus: rootInventory.corpus,
    years: years,
    expectedStartYearRoc: APP_CONFIG.START_ROC_YEAR,
    expectedEndYearRoc: expectedEnd,
    expectedYearCount: expectedYears.length,
    foundYearCount: years.length,
    uniqueYearCount: Object.keys(seenYears).length,
    missingYears: missingYears,
    duplicateYearFolders: duplicateYearFolders,
    complete: missingYears.length === 0 && duplicateYearFolders.length === 0,
    scanMethod: 'Drive API v3：逐頁讀取根資料夾直接子項目',
    checkedAtTaipei: nowTaipei_(),
    timezone: APP_CONFIG.TIMEZONE
  };
}

/** 判斷 PDF 時同時檢查 MIME 類型與 .pdf 副檔名，避免 MIME 標記異常而漏算。 */
function isPdfDriveFile_(file) {
  return String(file && file.mimeType || '').toLowerCase() === PDF_MIME || /\.pdf$/i.test(String(file && file.name || ''));
}

/** 僅允許薪津根資料夾底下的年度資料夾；根目錄檔案不會進入匯入。 */
function getAllowedSourceFolders_() {
  var yearInfo = listYearFolders_();
  return yearInfo.years.map(function(item) {
    return { id: item.folderId, name: item.folderName, yearRoc: item.yearRoc };
  });
}

function testAnnualFolderScan() {
  var info = listYearFolders_();
  Logger.log('年度根資料夾：%s', info.rootFolderName);
  Logger.log('預期年度：%s；找到資料夾：%s；不同年度：%s', info.expectedYearCount, info.foundYearCount, info.uniqueYearCount);
  Logger.log('缺少年份：%s', info.missingYears.length ? info.missingYears.join('、') : '無');
  Logger.log('重複年度資料夾：%s', info.duplicateYearFolders.length ? JSON.stringify(info.duplicateYearFolders) : '無');
  Logger.log('根目錄 PDF：%s', info.rootDirectPdfCount);
  return info;
}

function findPayrollPdfsInFolder_(folderId, folderYearRoc, knownFolderMeta) {
  var folderMeta = knownFolderMeta || getDriveItemMeta_(folderId);
  var listed = listDirectDriveChildren_(folderId, folderMeta);
  var pdfFiles = listed.files.filter(isPdfDriveFile_);
  var mimePdfCount = listed.files.filter(function(file) { return String(file.mimeType || '').toLowerCase() === PDF_MIME; }).length;
  var extensionPdfCount = listed.files.filter(function(file) { return /\.pdf$/i.test(String(file.name || '')); }).length;
  var payrollFiles = [];
  var mismatchedYearFiles = [];
  pdfFiles.forEach(function(file) {
    var parsedName = parsePayrollFilename_(file.name);
    if (!parsedName) return;
    if (folderYearRoc && parsedName.yearRoc !== folderYearRoc) {
      mismatchedYearFiles.push({ fileName: file.name, filenameYearRoc: parsedName.yearRoc, folderYearRoc: folderYearRoc, fileId: file.id });
      return;
    }
    payrollFiles.push({
      id: file.id,
      name: file.name,
      mimeType: file.mimeType || '',
      modifiedTime: file.modifiedTime || '',
      size: file.size || '',
      md5Checksum: file.md5Checksum || '',
      webViewLink: file.webViewLink || '',
      parents: file.parents || [folderId],
      sourceFolderId: folderId,
      sourceFolderName: folderMeta.name || '',
      yearAD: parsedName.yearAD,
      yearRoc: parsedName.yearRoc,
      month: parsedName.month,
      documentType: parsedName.documentType,
      documentKey: parsedName.documentKey
    });
  });
  var pdfDetails = pdfFiles.map(function(file) {
    var parsedName = parsePayrollFilename_(file.name);
    var yearMismatch = !!(parsedName && folderYearRoc && parsedName.yearRoc !== folderYearRoc);
    return {
      fileId: file.id,
      fileName: file.name || '',
      mimeType: file.mimeType || '',
      sizeBytes: Number(file.size || 0),
      modifiedTime: file.modifiedTime || null,
      hasPdfExtension: /\.pdf$/i.test(String(file.name || '')),
      mimeTypeIsPdf: String(file.mimeType || '').toLowerCase() === PDF_MIME,
      isPayrollFilename: !!parsedName && !yearMismatch,
      filenameYearRoc: parsedName ? parsedName.yearRoc : null,
      filenameMonth: parsedName ? parsedName.month : null,
      documentType: parsedName ? parsedName.documentType : null,
      folderYearMismatch: yearMismatch
    };
  });
  return {
    files: payrollFiles,
    pdfDetails: pdfDetails,
    allItemCount: listed.files.length,
    nonPdfItemCount: listed.files.length - pdfFiles.length,
    totalPdfCount: pdfFiles.length,
    mimePdfCount: mimePdfCount,
    extensionPdfCount: extensionPdfCount,
    payrollPdfCount: payrollFiles.length,
    ignoredPdfCount: pdfFiles.length - payrollFiles.length,
    pageCount: listed.pageCount,
    corpus: listed.corpus,
    incompleteSearch: listed.incompleteSearch,
    mismatchedYearFiles: mismatchedYearFiles
  };
}

function collectAllPayrollPdfs_() {
  var yearInfo = listYearFolders_();
  var folders = yearInfo.years.map(function(item) {
    return { id: item.folderId, name: item.folderName, yearRoc: item.yearRoc, meta: { id: item.folderId, name: item.folderName, mimeType: 'application/vnd.google-apps.folder', driveId: item.driveId || '' } };
  });
  var all = [];
  var allPdfDetails = [];
  var folderStats = [];
  var folderErrors = [];
  var totalPdfCount = 0;
  var payrollPdfCount = 0;
  var ignoredPdfCount = 0;
  var mimePdfCount = 0;
  var extensionPdfCount = 0;
  var allItemCount = 0;
  folders.forEach(function(folder) {
    try {
      var inventory = findPayrollPdfsInFolder_(folder.id, folder.yearRoc, folder.meta);
      inventory.files.forEach(function(item) {
        item.sourceFolderName = folder.name;
        all.push(item);
      });
      inventory.pdfDetails.forEach(function(item) {
        item.folderName = folder.name;
        item.folderYearRoc = folder.yearRoc;
        allPdfDetails.push(item);
      });
      totalPdfCount += inventory.totalPdfCount;
      payrollPdfCount += inventory.payrollPdfCount;
      ignoredPdfCount += inventory.ignoredPdfCount;
      mimePdfCount += inventory.mimePdfCount;
      extensionPdfCount += inventory.extensionPdfCount;
      allItemCount += inventory.allItemCount;
      folderStats.push({
        yearRoc: folder.yearRoc,
        folderName: folder.name,
        itemCount: inventory.allItemCount,
        nonPdfItemCount: inventory.nonPdfItemCount,
        pdfCount: inventory.totalPdfCount,
        mimePdfCount: inventory.mimePdfCount,
        extensionPdfCount: inventory.extensionPdfCount,
        payrollPdfCount: inventory.payrollPdfCount,
        ignoredPdfCount: inventory.ignoredPdfCount,
        pageCount: inventory.pageCount,
        corpus: inventory.corpus,
        mismatchedYearFiles: inventory.mismatchedYearFiles,
        status: 'ok'
      });
    } catch (err) {
      var errorMessage = String(err && err.message ? err.message : err);
      folderErrors.push({ yearRoc: folder.yearRoc, folderName: folder.name, code: err && err.code || 'FOLDER_SCAN_ERROR', error: errorMessage, pageCount: err && err.pageCount || null });
      folderStats.push({ yearRoc: folder.yearRoc, folderName: folder.name, itemCount: null, nonPdfItemCount: null, pdfCount: null, mimePdfCount: null, extensionPdfCount: null, payrollPdfCount: null, ignoredPdfCount: null, status: 'error', error: errorMessage });
    }
  });
  var seen = {};
  var duplicateFileIds = [];
  all = all.filter(function(item) {
    if (seen[item.id]) { duplicateFileIds.push(item.id); return false; }
    seen[item.id] = true;
    return true;
  });
  all.sort(function(a, b) {
    if (a.yearAD !== b.yearAD) return a.yearAD - b.yearAD;
    if (a.month !== b.month) return a.month - b.month;
    return String(a.documentType).localeCompare(String(b.documentType));
  });
  return {
    files: all,
    pdfDetails: allPdfDetails,
    allItemCount: allItemCount,
    totalPdfCount: totalPdfCount,
    mimePdfCount: mimePdfCount,
    extensionPdfCount: extensionPdfCount,
    payrollPdfCount: payrollPdfCount,
    ignoredPdfCount: ignoredPdfCount,
    duplicateFileIds: duplicateFileIds,
    folderStats: folderStats,
    folderErrors: folderErrors,
    yearFolderStatus: yearInfo
  };
}

function listAllPayrollPdfs_() {
  var result = collectAllPayrollPdfs_();
  if (result.folderErrors.length) {
    throw new Error('部分年度資料夾讀取失敗：' + result.folderErrors.map(function(x) { return x.folderName + '（' + x.error + '）'; }).join('；'));
  }
  if ((result.yearFolderStatus.duplicateYearFolders || []).length) {
    throw new Error('年度資料夾有重複：' + result.yearFolderStatus.duplicateYearFolders.map(function(x) { return x.folderName + '（' + x.folderId + '）'; }).join('、') + '。請先整理重複資料夾。');
  }
  if (result.duplicateFileIds.length) {
    throw new Error('同一 PDF fileId 出現在多個年度資料夾，為避免重複匯入已暫停：' + result.duplicateFileIds.join('、'));
  }
  // 缺少年份只代表歷史資料夾未齊，不應阻擋已成功讀取年度的 PDF。
  return result.files;
}

/** 只讀診斷：盤點 Drive、對照主 JSON，並對一份代表性 PDF 執行暫存 OCR 測試。 */
function pdfDiagnostics_(payload) {
  payload = payload || {};
  var startedAt = new Date().getTime();
  var report = {
    reportType: 'honghe-payroll-pdf-diagnostics',
    reportVersion: 4,
    appName: APP_CONFIG.APP_NAME,
    gasVersion: APP_CONFIG.VERSION,
    generatedAtTaipei: nowTaipei_(),
    timezone: APP_CONFIG.TIMEZONE,
    privacy: { containsSalaryAmounts: true, containsRawOcrText: false, containsApiKeys: false, containsPasswords: false, containsAccessTokens: false, sourcePdfsModified: false, masterJsonModified: false, temporaryOcrDocumentCreatedAndTrashed: false },
    scan: {},
    documents: {},
    ocrSample: { attempted: false, success: false, reason: '尚未執行。' },
    warnings: []
  };
  var inventory = null;
  try {
    inventory = collectAllPayrollPdfs_();
    var pdfDetails = inventory.pdfDetails || [];
    report.scan = {
      success: inventory.folderErrors.length === 0 && (inventory.yearFolderStatus.duplicateYearFolders || []).length === 0 && inventory.duplicateFileIds.length === 0,
      canImport: inventory.folderErrors.length === 0 && (inventory.yearFolderStatus.duplicateYearFolders || []).length === 0 && inventory.duplicateFileIds.length === 0,
      coverageComplete: inventory.yearFolderStatus.complete,
      rootFolder: inventory.yearFolderStatus,
      totals: {
        allDirectItems: inventory.allItemCount,
        pdfByMimeType: inventory.mimePdfCount,
        pdfByExtension: inventory.extensionPdfCount,
        pdfUnionCount: inventory.totalPdfCount,
        payrollFilenameCount: inventory.payrollPdfCount,
        ignoredPdfCount: inventory.ignoredPdfCount,
        payrollFileIdUniqueCount: inventory.files.length,
        allPdfFileIdUniqueCount: (function(){var ids={};pdfDetails.forEach(function(x){ids[x.fileId]=true;});return Object.keys(ids).length;})(),
        duplicateFileIdsAcrossFolders: inventory.duplicateFileIds.length
      },
      folderStats: inventory.folderStats,
      folderErrors: inventory.folderErrors,
      duplicateFileIds: inventory.duplicateFileIds,
      pdfFiles: pdfDetails
    };
    if (inventory.folderErrors.length) report.warnings.push('有年度資料夾讀取失敗；該年度數量不完整，不可據此匯入。');
    if ((inventory.yearFolderStatus.missingYears || []).length) report.warnings.push('缺少年度資料夾：' + inventory.yearFolderStatus.missingYears.join('、') + ' 年；這會降低歷史覆蓋範圍，但不阻擋已找到年度的 PDF 匯入。');
    if ((inventory.yearFolderStatus.duplicateYearFolders || []).length) report.warnings.push('根目錄有重複年度資料夾；為避免同年度資料重複匯入，本次暫停匯入，請先整理。');
    if (Number(inventory.yearFolderStatus.rootDirectPdfCount || 0) > 0) report.warnings.push('PDF 根目錄直接存放了 PDF；依目前規則只掃描年度子資料夾，根目錄 PDF 不會匯入。');
    if (inventory.mimePdfCount !== inventory.extensionPdfCount) report.warnings.push('PDF MIME 類型數與 .pdf 副檔名數不一致，已改以兩者聯集計數，請檢查各檔案 mimeType。');
  } catch (scanError) {
    report.scan = { success: false, error: String(scanError && scanError.message ? scanError.message : scanError), code: scanError && scanError.code || 'SCAN_ERROR' };
    report.warnings.push('Drive 盤點程序發生錯誤，無法完成全部年度掃描。');
  }

  var master = null;
  try {
    var masterFile = findMasterJsonFile_();
    master = readMasterJson_() || createEmptyMaster_();
    var docs = master.documents || [];
    var statusCounts = {};
    var documentSummaries = [];
    docs.forEach(function(doc) {
      var status = String(doc.status || 'unknown');
      statusCounts[status] = (statusCounts[status] || 0) + 1;
      documentSummaries.push({
        fileId: doc.source && doc.source.fileId || '',
        fileName: doc.source && doc.source.fileName || '',
        yearRoc: Number(doc.yearRoc || doc.source && doc.source.yearRoc || 0) || null,
        month: Number(doc.month || doc.source && doc.source.month || 0) || null,
        documentType: doc.documentType || doc.source && doc.source.documentType || '',
        status: status,
        parsedAtTaipei: doc.parsedAtTaipei || null,
        rawTextLength: String(doc.rawText || '').length,
        warningCount: (doc.warnings || []).length,
        warnings: (doc.warnings || []).map(function(x) { return String(x); }),
        rawTextLength: String(doc.rawText || '').length,
        rawTextSaved: !!doc.rawText,
        fields: doc.fields || null,
        audit: doc.audit || null,
        sourceDetails: doc.sourceDetails || null,
        fieldPresence: {
          grossSubtotal: !!(doc.fields && isFiniteNumber_(doc.fields.grossSubtotal)),
          deductionSubtotal: !!(doc.fields && isFiniteNumber_(doc.fields.deductionSubtotal)),
          netPay: !!(doc.fields && isFiniteNumber_(doc.fields.netPay)),
          taxableSubtotal: !!(doc.fields && isFiniteNumber_(doc.fields.taxableSubtotal)),
          shiftIncomeComplete: !!(doc.fields && doc.fields.shiftIncome && doc.fields.shiftIncome.complete)
        }
      });
    });
    report.documents = {
      success: true,
      cloudMasterJsonFound: !!masterFile,
      cloudMasterJsonFileName: masterFile ? masterFile.getName() : APP_CONFIG.MASTER_JSON_FILE_NAME,
      cloudMasterJsonSizeBytes: masterFile ? masterFile.getSize() : 0,
      masterRevision: Number(master.revision || 0),
      documentCount: docs.length,
      statusCounts: statusCounts,
      records: documentSummaries
    };
    try { report.queue = queueStatusSummary_(readPdfQueue_()); }
    catch (queueError) { report.queue = { found: false, status: 'diagnostic_error', error: String(queueError && queueError.message ? queueError.message : queueError) }; report.warnings.push('讀取 PDF 排程佇列狀態失敗。'); }
  } catch (masterError) {
    report.documents = { success: false, error: String(masterError && masterError.message ? masterError.message : masterError) };
    report.warnings.push('主 JSON 讀取失敗，無法對照既有 PDF 處理紀錄。');
  }

  if (payload.runOcrSample === true && inventory && inventory.files.length) {
    var fileById = {};
    inventory.files.forEach(function(file) { fileById[file.id] = file; });
    var processedById = indexDocumentsByFileId_(master && master.documents || []);
    var candidates = inventory.files.filter(function(file) {
      var doc = processedById[file.id];
      return doc && (doc.status === 'parse_failed' || doc.status === 'needs_review');
    });
    if (!candidates.length) candidates = inventory.files.slice();
    candidates.sort(function(a, b) {
      return (b.yearRoc * 100 + b.month) - (a.yearRoc * 100 + a.month) || String(b.documentType).localeCompare(String(a.documentType));
    });
    var sample = payload.sampleFileId && fileById[String(payload.sampleFileId)] ? fileById[String(payload.sampleFileId)] : candidates[0];
    report.ocrSample = {
      attempted: true,
      success: false,
      selection: payload.sampleFileId ? 'user_selected' : 'latest_failed_or_latest_payroll_pdf',
      fileId: sample.id,
      fileName: sample.name,
      yearRoc: sample.yearRoc,
      month: sample.month,
      documentType: sample.documentType,
      mimeType: sample.mimeType || '',
      sizeBytes: Number(sample.size || 0),
      modifiedTime: sample.modifiedTime || null,
      conversionMethod: 'Drive API v3 files.create：最小參數 {name,mimeType=Google Docs} + 原始 application/pdf Blob',
      ocrLanguageHint: 'automatic',
      ocrLanguageParameterUsed: false,
      optionalQueryParametersUsed: [],
      languageDetection: '未傳送 ocrLanguage 查詢參數，交由 Google Drive 自動偵測語言；實際繁體中文辨識完整度以抽樣結果為準',
      startedAtTaipei: nowTaipei_()
    };
    var ocrStarted = new Date().getTime();
    var converted = null;
    try {
      converted = convertPdfToText_(sample.id, sample.name);
      report.ocrSample.ocrTextReadSuccess = true;
      report.ocrSample.durationMs = new Date().getTime() - ocrStarted;
      report.ocrSample.textCharacterCount = converted.text.length;
      report.ocrSample.documentReadAttempts = converted.readAttempts || null;
      report.ocrSample.consecutiveStableReads = converted.stableReads || null;
      report.ocrSample.textLineCount = converted.text.split(/\r?\n/).filter(function(line) { return line.trim(); }).length;
      report.ocrSample.tableRowCount = (converted.rows || []).length;
      report.ocrSample.temporaryOcrDocumentCreated = !!converted.temporaryDocCreated;
      report.ocrSample.temporaryOcrDocumentCleanupAttempted = !!converted.temporaryDocCleanupAttempted;
      report.ocrSample.temporaryOcrDocumentCleanupSucceeded = converted.temporaryDocCleanupSucceeded !== false;
      if (converted.temporaryDocCreated && converted.temporaryDocCleanupSucceeded === false) report.ocrSample.temporaryDocId = converted.temporaryDocId || null;
      report.privacy.temporaryOcrDocumentCreatedAndTrashed = !!converted.temporaryDocCleanupSucceeded;
      if (converted.temporaryDocCreated && converted.temporaryDocCleanupSucceeded === false) report.warnings.push('OCR 暫存文件未能移至垃圾桶，需人工檢查暫存檔。');
    } catch (ocrError) {
      report.ocrSample.ocrTextReadSuccess = false;
      report.ocrSample.errorStage = (ocrError && ocrError.code === 'DRIVE_V3_PDF_CONVERSION_FAILED' || ocrError && ocrError.code === 'DRIVE_V3_INVALID_CONVERSION_RESULT')
        ? 'drive_v3_pdf_to_google_docs_conversion' : 'google_docs_document_read';
      report.ocrSample.error = String(ocrError && ocrError.message ? ocrError.message : ocrError);
      report.ocrSample.errorCode = ocrError && ocrError.code || 'OCR_TEST_ERROR';
      report.ocrSample.apiErrorName = ocrError && ocrError.apiErrorName || null;
      report.ocrSample.apiErrorStack = ocrError && ocrError.apiErrorStack || null;
      report.ocrSample.requestShape = ocrError && ocrError.requestShape || null;
      report.ocrSample.ocrLanguageParameterUsed = ocrError && typeof ocrError.ocrLanguageParameterUsed === 'boolean' ? ocrError.ocrLanguageParameterUsed : false;
      report.ocrSample.temporaryOcrDocumentCreated = !!(ocrError && ocrError.temporaryDocCreated);
      report.ocrSample.temporaryOcrDocumentCleanupAttempted = !!(ocrError && ocrError.temporaryDocCleanupAttempted);
      report.ocrSample.temporaryOcrDocumentCleanupSucceeded = ocrError && ocrError.temporaryDocCleanupSucceeded === null ? null : !!(ocrError && ocrError.temporaryDocCleanupSucceeded);
      if (ocrError && ocrError.temporaryDocCreated && ocrError.temporaryDocCleanupSucceeded === false) report.ocrSample.temporaryDocId = ocrError.temporaryDocId || null;
      report.privacy.temporaryOcrDocumentCreatedAndTrashed = !!(ocrError && ocrError.temporaryDocCleanupSucceeded);
      if (ocrError && ocrError.temporaryDocCreated && ocrError.temporaryDocCleanupSucceeded === false) report.warnings.push('OCR 測試失敗後，暫存文件未能移至垃圾桶，需人工檢查暫存檔。');
      report.ocrSample.durationMs = new Date().getTime() - ocrStarted;
      report.warnings.push('抽樣 OCR 失敗，請依 ocrSample.error 追查轉換／讀取階段。');
    }

    if (converted) {
      var rows = converted.rows || [];
      var widthCounts = {};
      rows.forEach(function(row) { var width = Array.isArray(row) ? row.length : 1; widthCounts[width] = (widthCounts[width] || 0) + 1; });
      report.ocrSample.rowCellCountDistribution = widthCounts;
      report.ocrSample.anchorChecks = {
        grossSubtotal: /應發小計/.test(converted.text),
        deductionSubtotal: /代扣款小計/.test(converted.text),
        netPay: /實發薪津/.test(converted.text),
        taxableSubtotal: /應稅薪資所得/.test(converted.text),
        employeeYearMonth: /\d{2,3}\s*年.{0,6}\d{1,2}\s*月/.test(converted.text)
      };
      try {
        var parsed = parsePayrollText_(converted.text, converted.rows, sample);
        report.ocrSample.parserSuccess = true;
        report.ocrSample.parserStatus = parsed.status;
        report.ocrSample.parseCompleted = true;
        report.ocrSample.parserWarnings = (parsed.warnings || []).map(function(x) { return String(x); });
        report.ocrSample.fieldPresence = {
          grossSubtotal: !!(parsed.fields && isFiniteNumber_(parsed.fields.grossSubtotal)),
          deductionSubtotal: !!(parsed.fields && isFiniteNumber_(parsed.fields.deductionSubtotal)),
          netPay: !!(parsed.fields && isFiniteNumber_(parsed.fields.netPay)),
          taxableSubtotal: !!(parsed.fields && isFiniteNumber_(parsed.fields.taxableSubtotal)),
          shiftIncomeComplete: !!(parsed.fields && parsed.fields.shiftIncome && parsed.fields.shiftIncome.complete)
        };
        report.ocrSample.success = parsed.status === 'parsed';
      } catch (parserError) {
        report.ocrSample.success = false;
        report.ocrSample.parserSuccess = false;
        report.ocrSample.parseCompleted = false;
        report.ocrSample.errorStage = 'payroll_field_parser';
        report.ocrSample.parserError = String(parserError && parserError.message ? parserError.message : parserError);
        report.warnings.push('OCR 已取得文字，但薪津欄位解析程序發生錯誤。');
      }
    }
  } else if (payload.runOcrSample === true) {
    report.ocrSample = { attempted: false, success: false, reason: '沒有找到符合薪津檔名規則的 PDF，無法進行抽樣 OCR。' };
  } else {
    report.ocrSample = { attempted: false, success: false, reason: '完整診斷匯出不會自動執行 OCR；如需測試請明確呼叫抽樣診斷。' };
  }

  report.durationMs = new Date().getTime() - startedAt;
  report.generatedAtTaipei = nowTaipei_();
  report.privacy.containsSalaryAmounts = true;
  report.privacy.containsRawOcrText = false;
  return report;
}

function parsePayrollFilename_(name) {
  var value = String(name || '').trim();
  var match = value.match(/^(\d{4})(\d{2})(01|02)中油薪津表\.pdf$/i);
  var yearAD;
  var yearRoc;
  var month;
  var type;
  if (match) {
    // 西元格式：20261201中油薪津表.pdf
    yearAD = Number(match[1]);
    month = Number(match[2]);
    type = match[3];
    yearRoc = yearAD - 1911;
  } else {
    match = value.match(/^(\d{2,3})(\d{2})(01|02)中油薪津表\.pdf$/i);
    if (!match) return null;
    // 民國格式：970301、1000301、1141202。
    yearRoc = Number(match[1]);
    month = Number(match[2]);
    type = match[3];
    yearAD = yearRoc + 1911;
  }
  if (!isFinite(yearRoc) || !isFinite(month) || month < 1 || month > 12) return null;
  if (yearRoc < APP_CONFIG.START_ROC_YEAR) return null;
  if (yearRoc === APP_CONFIG.START_ROC_YEAR && month < APP_CONFIG.START_MONTH) return null;
  return {
    yearAD: yearAD,
    yearRoc: yearRoc,
    month: month,
    documentType: type,
    // 統一轉成西元年月作為鍵，避免民國／西元兩種命名造成重複計薪。
    documentKey: String(yearAD) + pad2_(month) + type
  };
}

function listPdfs_(yearValue) {
  var yearRoc = toRocYear_(yearValue);
  if (!yearRoc) throw new Error('請提供有效年度，例如 115。');
  var master = readMasterJson_() || createEmptyMaster_();
  var processed = indexDocumentsByFileId_(master.documents);
  var files = listAllPayrollPdfs_().filter(function(f) { return f.yearRoc === yearRoc; });
  return {
    yearRoc: yearRoc,
    yearAD: yearRoc + 1911,
    pdfCount: files.length,
    pdfs: files.map(function(f) {
      return {
        id: f.id,
        name: f.name,
        month: f.month,
        documentType: f.documentType,
        documentKey: f.documentKey,
        sourceFolderName: f.sourceFolderName,
        converted: !!processed[f.id],
        existingStatus: processed[f.id] ? processed[f.id].status : 'not_converted',
        webViewLink: f.webViewLink
      };
    }),
    checkedAtTaipei: nowTaipei_()
  };
}

/**
 * 每月 10 日起，掃描所有年度資料夾，辨識所有月份的 01／02。
 * 只用 Drive fileId 判斷是否已解析，不檢查舊 PDF 的修改時間。
 * 首次沒有任何資料時不受每月 10 日限制；force=true 可手動強制掃描。
 */
function scanNewPdfs_(payload) {
  var master = readMasterJson_() || createEmptyMaster_();
  var dateParts = taipeiDateParts_();
  var isInitial = !master.documents || master.documents.length === 0;
  if (!payload.force && !isInitial && dateParts.day < 10) {
    return {
      skippedBySchedule: true,
      reason: '每月 10 日起自動檢查；目前尚未到台灣時間每月 10 日。',
      serverTimeTaipei: nowTaipei_(),
      taipeiDate: dateParts.date,
      newFiles: [],
      duplicateGroups: []
    };
  }

  var inventory = collectAllPayrollPdfs_();
  var files = inventory.files;
  var processed = indexDocumentsByFileId_(master.documents || []);
  var groups = {};
  files.forEach(function(file) {
    if (!groups[file.documentKey]) groups[file.documentKey] = [];
    groups[file.documentKey].push(file);
  });

  var duplicateGroups = [];
  Object.keys(groups).forEach(function(key) {
    if (groups[key].length > 1) {
      duplicateGroups.push({
        documentKey: key,
        files: groups[key].map(function(f) { return { fileId: f.id, fileName: f.name, folderName: f.sourceFolderName }; }),
        message: '同一月份與類型找到多個不同 PDF 檔案，為避免重複計薪，請先人工確認。'
      });
    }
  });
  var duplicateKeys = {};
  duplicateGroups.forEach(function(g) { duplicateKeys[g.documentKey] = true; });

  var newFiles = files.filter(function(file) {
    // 所有已存在紀錄一律排除；parse_failed 僅能由使用者逐筆手動重試。
    return !processed[file.id] && !duplicateKeys[file.documentKey];
  }).map(function(file) {
    return {
      fileId: file.id,
      fileName: file.name,
      yearRoc: file.yearRoc,
      yearAD: file.yearAD,
      month: file.month,
      documentType: file.documentType,
      documentKey: file.documentKey,
      sourceFolderName: file.sourceFolderName,
      webViewLink: file.webViewLink,
    };
  });

  // 舊解析失敗紀錄只列為「可手動重試」，不會混入新檔，也不會在開啟程式時自動處理。
  var failedFiles = files.filter(function(file) {
    return processed[file.id] && processed[file.id].status === 'parse_failed' && !duplicateKeys[file.documentKey];
  }).map(function(file) {
    var record = processed[file.id];
    return {
      fileId: file.id,
      fileName: file.name,
      yearRoc: file.yearRoc,
      yearAD: file.yearAD,
      month: file.month,
      documentType: file.documentType,
      documentKey: file.documentKey,
      sourceFolderName: file.sourceFolderName,
      webViewLink: file.webViewLink,
      retryExistingFailed: true,
      previousErrorCode: record.errorCode || null
    };
  });

  var coverageComplete = inventory.yearFolderStatus.complete;
  var scanReady = inventory.folderErrors.length === 0 &&
    (inventory.yearFolderStatus.duplicateYearFolders || []).length === 0 &&
    inventory.duplicateFileIds.length === 0;
  // scanComplete 表示所有「已找到的年度資料夾」均已完成盤點；缺少年份另由 coverageComplete 表示，不阻擋已找到年度匯入。
  var scanComplete = scanReady;
  return {
    skippedBySchedule: false,
    allDirectItemCount: inventory.allItemCount,
    totalPdfCount: inventory.totalPdfCount,
    mimePdfCount: inventory.mimePdfCount,
    extensionPdfCount: inventory.extensionPdfCount,
    payrollPdfCount: inventory.payrollPdfCount,
    ignoredPdfCount: inventory.ignoredPdfCount,
    processedPdfCount: Object.keys(processed).length,
    newPdfCount: newFiles.length,
    availableNewFileCount: newFiles.length,
    failedFileCount: failedFiles.length,
    duplicateGroups: duplicateGroups,
    newFiles: scanReady ? newFiles : [],
    failedFiles: scanReady ? failedFiles : [],
    folderStats: inventory.folderStats,
    folderErrors: inventory.folderErrors,
    yearFolderStatus: inventory.yearFolderStatus,
    scanComplete: scanComplete,
    coverageComplete: coverageComplete,
    scanReady: scanReady,
    canImport: scanReady,
    scannedAtTaipei: nowTaipei_(),
    timezone: APP_CONFIG.TIMEZONE,
    masterRevision: Number(master.revision || 0)
  };
}


// -----------------------------------------------------------------------------
// PDF 轉文字：Drive API 轉成暫存 Google 文件，讀取後立即移至垃圾桶
// -----------------------------------------------------------------------------

function convertPdfToText_(fileId, originalName) {
  var pdfFile = DriveApp.getFileById(fileId);
  var blob = pdfFile.getBlob().setContentType(PDF_MIME);
  var safeBase = String(originalName || 'payroll').replace(/[^\w\u4e00-\u9fff-]/g, '_').replace(/\.pdf$/i, '');
  var tempName = '_TEMP_OCR_' + safeBase + '_' + Utilities.getUuid();
  var tempDoc = null;
  var result = null;
  var operationError = null;
  var cleanupAttempted = false;
  var cleanupSucceeded = null;
  try {
    tempDoc = createGoogleDocFromPdfWithOcr_(blob, tempName);
    result = readGoogleDocContentWithRetry_(tempDoc.id);
  } catch (err) {
    operationError = err;
  } finally {
    if (tempDoc && tempDoc.id) {
      cleanupAttempted = true;
      try {
        DriveApp.getFileById(tempDoc.id).setTrashed(true);
        cleanupSucceeded = true;
      } catch (cleanupError) {
        cleanupSucceeded = false;
        console.warn('暫存 OCR 文件移至垃圾桶失敗：' + cleanupError.message);
      }
    }
  }
  if (operationError) {
    // 保留轉換函式內部（例如 MIME 不符後已自行清理）的暫存檔狀態，不覆蓋成 false/null。
    if (typeof operationError.temporaryDocCreated === 'undefined') operationError.temporaryDocCreated = !!(tempDoc && tempDoc.id);
    if (typeof operationError.temporaryDocId === 'undefined') operationError.temporaryDocId = tempDoc && tempDoc.id || null;
    if (typeof operationError.temporaryDocCleanupAttempted === 'undefined') operationError.temporaryDocCleanupAttempted = cleanupAttempted;
    if (typeof operationError.temporaryDocCleanupSucceeded === 'undefined') operationError.temporaryDocCleanupSucceeded = cleanupSucceeded;
    throw operationError;
  }
  if (!result || !result.text || result.text.replace(/\s/g, '').length < 20) {
    var shortError = new Error('PDF 轉換後沒有取得足夠文字。請檢查 PDF 是否可讀，必要時人工核對。');
    shortError.code = 'OCR_TEXT_TOO_SHORT';
    shortError.temporaryDocCreated = !!(tempDoc && tempDoc.id);
    shortError.temporaryDocCleanupAttempted = cleanupAttempted;
    shortError.temporaryDocCleanupSucceeded = cleanupSucceeded;
    throw shortError;
  }
  result.text = normalizeDigits_(result.text);
  result.temporaryDocCreated = !!(tempDoc && tempDoc.id);
  result.temporaryDocId = tempDoc && tempDoc.id || null;
  result.temporaryDocCleanupAttempted = cleanupAttempted;
  result.temporaryDocCleanupSucceeded = cleanupSucceeded;
  return result;
}

/**
 * 使用 Advanced Drive API v3 將 PDF 匯入為 Google 文件，藉由匯入流程觸發 OCR。
 * 為避免目前環境在 ocrLanguage／supportsAllDrives 查詢參數上回傳 Invalid Value，
 * 採用最小有效請求：只傳目標 Google Docs MIME metadata 與原始 PDF Blob，不附加選用查詢參數。
 * OCR 語言由 Drive 自動偵測；不要將 PDF Blob 改成 Google Docs MIME。
 */
function createGoogleDocFromPdfWithOcr_(pdfBlob, tempName) {
  var sourceMime = String(pdfBlob && pdfBlob.getContentType ? pdfBlob.getContentType() : '').toLowerCase();
  var sourceBytes = pdfBlob && pdfBlob.getBytes ? pdfBlob.getBytes().length : 0;
  if (sourceMime !== PDF_MIME || sourceBytes <= 0) {
    var sourceError = new Error('OCR 上傳來源不是有效 PDF Blob：MIME=' + (sourceMime || '空白') + '，位元組=' + sourceBytes);
    sourceError.code = 'OCR_SOURCE_BLOB_INVALID';
    throw sourceError;
  }
  var resource = { name: tempName, mimeType: GOOGLE_DOCS_MIME };
  var created;
  try {
    // Apps Script Advanced Drive v3：PDF media + Google Docs target MIME 即為匯入／OCR 觸發方式。
    // 特意不傳 ocrLanguage、supportsAllDrives 或 fields，縮減可能造成 Invalid Value 的參數。
    created = Drive.Files.create(resource, pdfBlob);
  } catch (err) {
    var rawMessage = String(err && err.message ? err.message : err);
    var createError = new Error('Drive API v3 最小參數 PDF→Google 文件轉換失敗：' + rawMessage);
    createError.code = 'DRIVE_V3_PDF_CONVERSION_FAILED';
    createError.apiErrorName = err && err.name ? String(err.name) : '';
    createError.apiErrorStack = err && err.stack ? String(err.stack).slice(0, 1200) : '';
    createError.requestShape = 'Drive.Files.create({name,mimeType:GoogleDocs}, originalPdfBlob)';
    createError.ocrLanguageParameterUsed = false;
    throw createError;
  }
  if (!created || !created.id || created.mimeType !== GOOGLE_DOCS_MIME) {
    var cleanupSucceeded = null;
    if (created && created.id) {
      try { DriveApp.getFileById(created.id).setTrashed(true); cleanupSucceeded = true; }
      catch (cleanupError) { cleanupSucceeded = false; console.warn('轉換結果 MIME 不符，暫存檔清理失敗：' + cleanupError.message); }
    }
    var invalidError = new Error('Drive API v3 未回傳有效的 Google 文件 ID 或轉換後 MIME 類型。實際 MIME：' + String(created && created.mimeType || '未回傳'));
    invalidError.code = 'DRIVE_V3_INVALID_CONVERSION_RESULT';
    invalidError.temporaryDocCreated = !!(created && created.id);
    invalidError.temporaryDocId = created && created.id || null;
    invalidError.temporaryDocCleanupAttempted = !!(created && created.id);
    invalidError.temporaryDocCleanupSucceeded = cleanupSucceeded;
    throw invalidError;
  }
  return { id: created.id, name: created.name || tempName, mimeType: created.mimeType };
}

function readGoogleDocContentWithRetry_(docId) {
  var lastError = null;
  var lastContent = null;
  var lastSignature = '';
  var stableReads = 0;
  for (var attempt = 0; attempt < 10; attempt++) {
    if (attempt) Utilities.sleep(1000 + Math.min(attempt * 350, 1800));
    try {
      var doc = DocumentApp.openById(docId);
      var body = doc.getBody();
      var rows = [];
      var lines = [];
      for (var i = 0; i < body.getNumChildren(); i++) {
        var child = body.getChild(i);
        var type = child.getType();
        if (type === DocumentApp.ElementType.TABLE) {
          var table = child.asTable();
          for (var r = 0; r < table.getNumRows(); r++) {
            var tableRow = table.getRow(r);
            var cells = [];
            for (var c = 0; c < tableRow.getNumCells(); c++) {
              cells.push(String(tableRow.getCell(c).getText() || '').replace(/[\r\n]+/g, ' ').trim());
            }
            rows.push(cells);
            lines.push(cells.join('\t'));
          }
        } else if (type === DocumentApp.ElementType.PARAGRAPH) {
          addTextLines_(child.asParagraph().getText(), lines, rows);
        } else if (type === DocumentApp.ElementType.LIST_ITEM) {
          addTextLines_(child.asListItem().getText(), lines, rows);
        }
      }
      var bodyText = body.getText() || '';
      if (!lines.length && bodyText) addTextLines_(bodyText, lines, rows);
      var combined = lines.join('\n');
      if (!combined.trim()) combined = bodyText;
      if (combined.trim()) {
        var signature = JSON.stringify({ text: combined, rows: rows });
        if (signature === lastSignature) stableReads++;
        else stableReads = 1;
        lastSignature = signature;
        lastContent = { text: combined, rows: rows, stableReads: stableReads, readAttempts: attempt + 1 };
        if (stableReads >= 2 && combined.replace(/\s/g, '').length >= 20) return lastContent;
      } else {
        stableReads = 0;
        lastSignature = '';
      }
    } catch (err) {
      lastError = err;
    }
  }
  if (lastContent) {
    var unstableError = new Error('已取得 OCR 文字，但連續讀取 10 次仍未穩定；最後文字長度 ' + lastContent.text.length + '，為避免使用不完整文字，本次不匯入。');
    unstableError.code = 'OCR_CONTENT_NOT_STABLE';
    unstableError.readAttempts = lastContent.readAttempts;
    throw unstableError;
  }
  var readError = new Error('讀取暫存 Google 文件失敗：' + (lastError ? lastError.message : '文件尚未完成轉換'));
  readError.code = 'OCR_DOCUMENT_READ_FAILED';
  throw readError;
}

function addTextLines_(value, lines, rows) {
  String(value || '').split(/\r?\n/).forEach(function(line) {
    if (line === '') return;
    lines.push(line);
    rows.push(splitLineCells_(line));
  });
}

function splitLineCells_(line) {
  var value = String(line || '');
  if (value.indexOf('\t') >= 0) return value.split('\t').map(function(x) { return x.trim(); });
  if (/\s{2,}/.test(value)) return value.trim().split(/\s{2,}/).map(function(x) { return x.trim(); });
  return [value.trim()];
}

function parsePayrollPdf_(file) {
  var converted = convertPdfToText_(file.id, file.name);
  var parsed = parsePayrollText_(converted.text, converted.rows, file);
  var source = {
    fileId: file.id,
    fileName: file.name,
    documentType: file.documentType,
    yearRoc: file.yearRoc,
    yearAD: file.yearAD,
    month: file.month,
    sourceFolderId: file.sourceFolderId || '',
    sourceFolderName: file.sourceFolderName || '',
    webViewLink: file.webViewLink || ''
  };
  return {
    documentKey: file.documentKey,
    yearRoc: file.yearRoc,
    yearAD: file.yearAD,
    month: file.month,
    documentType: file.documentType,
    autoRetryCount: Number(file.autoRetryCount || 0),
    source: source,
    parsedAtTaipei: nowTaipei_(),
    status: parsed.status,
    warnings: parsed.warnings,
    fields: parsed.fields,
    audit: parsed.audit,
    sourceDetails: parsed.sourceDetails,
    rawText: converted.text
  };
}

function parsePayrollText_(rawText, rows, file) {
  var text = normalizeDigits_(rawText || '');
  var lines = text.split(/\r?\n/).map(function(x) { return x.trim(); }).filter(function(x) { return x !== ''; });
  var tableRows = (rows || []).map(function(row) {
    if (Array.isArray(row)) return row.map(function(x) { return String(x || '').trim(); });
    return splitLineCells_(row);
  });
  if (!tableRows.length) tableRows = lines.map(function(line) { return splitLineCells_(line); });

  var warnings = [];
  var fields = {
    employee: parseEmployeeInfo_(text),
    basicIncome: parseGroup_(tableRows, lines, BASIC_INCOME_DEFS),
    bonusIncome: parseGroup_(tableRows, lines, BONUS_INCOME_DEFS),
    firstDeductions: parseGroup_(tableRows, lines, FIRST_DEDUCTION_DEFS),
    secondDeductions: parseGroup_(tableRows, lines, SECOND_DEDUCTION_DEFS),
    advances: parseGroup_(tableRows, lines, ADVANCE_DEFS),
    advanceDeductions: parseGroup_(tableRows, lines, ADVANCE_DEDUCTION_DEFS),
    advanceBalances: parseGroup_(tableRows, lines, ADVANCE_BALANCE_DEFS),
    tax: parseTaxBlock_(lines),
    retirement: parseRetirementBlock_(lines),
    otherDeductionDetails: parseOtherDeductionDetails_(lines),
    bonusDetails: parseBonusDetails_(text)
  };

  applySectionFallbacks_(fields, lines);
  fields.grossSubtotal = valueFromGroup_(fields.bonusIncome, 'grossSubtotal');
  if (fields.grossSubtotal == null) fields.grossSubtotal = findAmountNearAnchor_(lines, /應發小計/, 5, 'last');
  fields.deductionSubtotal = valueFromGroup_(fields.secondDeductions, 'deductionSubtotal');
  if (fields.deductionSubtotal == null) fields.deductionSubtotal = findAmountNearAnchor_(lines, /代扣款小計/, 5, 'last');
  fields.loanAdvanceSubtotal = valueFromGroup_(fields.advances, 'combinedAdvanceSubtotal');
  fields.loanDeductionSubtotal = valueFromGroup_(fields.advanceDeductions, 'loanDeductionSubtotal');
  if (fields.loanDeductionSubtotal == null) fields.loanDeductionSubtotal = findAmountNearAnchor_(lines, /借支扣款小計/, 6, 'last');
  fields.netPay = valueFromGroup_(fields.advanceBalances, 'netPay');
  if (fields.netPay == null) fields.netPay = findAmountNearAnchor_(lines, /實發薪津/, 6, 'last');
  fields.withholdingTax = valueFromGroup_(fields.firstDeductions, 'withholdingTax');
  fields.taxableFixed = fields.tax.fixedIncome;
  fields.taxableNonFixed = fields.tax.nonFixedIncome;
  fields.taxableSubtotal = fields.tax.taxableSubtotal;

  fields.shiftIncome = calculateShiftIncome_(fields);
  fields.untaxedIncome = null;
  if (isFiniteNumber_(fields.grossSubtotal) && isFiniteNumber_(fields.taxableSubtotal)) {
    var untaxedDifference = fields.grossSubtotal - fields.taxableSubtotal;
    if (untaxedDifference >= 0) fields.untaxedIncome = untaxedDifference;
    else warnings.push('應稅所得大於應發小計，免稅所得無法計算，請核對。');
  } else {
    warnings.push('缺少應發小計或應稅所得小計，無法計算免稅所得。');
  }

  if (!isFiniteNumber_(fields.grossSubtotal)) warnings.push('未能可靠擷取應發小計。');
  if (!isFiniteNumber_(fields.netPay)) warnings.push('未能可靠擷取實發薪津。');
  if (!isFiniteNumber_(fields.deductionSubtotal)) warnings.push('未能可靠擷取代扣款小計。');
  if (!isFiniteNumber_(fields.taxableSubtotal)) warnings.push('未能可靠擷取應稅薪資所得小計。');
  if (fields.basicIncome._matchedLabels < 3) warnings.push('薪給／津貼欄位配對不足，請核對原始 PDF。');
  if (fields.bonusIncome._matchedLabels < 3) warnings.push('獎金欄位配對不足，請核對原始 PDF。');
  if (!fields.shiftIncome.complete) warnings.push('輪班收入四個指定項目有欄位無法確認，輪班統計標示待核對。');
  if (!fields.employee.yearRoc || !fields.employee.month) warnings.push('無法從 PDF 內文確認薪津年月。');
  if (fields.employee.yearRoc && (fields.employee.yearRoc !== file.yearRoc || fields.employee.month !== file.month)) {
    warnings.push('PDF 內文年月與檔名年月不一致。');
  }

  var audit = buildDocumentAudit_(fields);
  if (audit.netPayMatches === false) warnings.push('實發薪津與應發、代扣及借支扣款的差額不一致。');
  if (audit.taxablePlusUntaxedMatches === false) warnings.push('應稅與免稅所得合計未能對上應發小計。');
  var detailSum = fields.otherDeductionDetails.reduce(function(sum, item) { return sum + Number(item.amount || 0); }, 0);
  if (fields.otherDeductionDetails.length && isFiniteNumber_(fields.secondDeductions.values.otherDeductionPrimary) && detailSum !== fields.secondDeductions.values.otherDeductionPrimary) {
    warnings.push('其他扣款明細合計與薪津表欄位金額不一致。');
  }
  var status = warnings.length ? 'needs_review' : 'parsed';
  return {
    status: status,
    warnings: uniqueStrings_(warnings),
    fields: fields,
    audit: audit,
    sourceDetails: {
      otherDeductionDetails: fields.otherDeductionDetails,
      bonusDetails: fields.bonusDetails,
      tax: fields.tax,
      retirement: fields.retirement
    }
  };
}

// -----------------------------------------------------------------------------
// 欄位定義與表格行解析
// -----------------------------------------------------------------------------

var BASIC_INCOME_DEFS = [
  { key: 'salary', labels: ['薪給'] },
  { key: 'backPay', labels: ['補發薪給'] },
  { key: 'dutyFee', labels: ['值班費'] },
  { key: 'overtimeFee', labels: ['加班費'] },
  { key: 'mealAllowance', labels: ['誤餐費'] },
  { key: 'nightMealFee', labels: ['夜點費'] },
  { key: 'nightMealNonShiftFee', labels: ['夜點費非輪班'] },
  { key: 'nightDutyFee', labels: ['值夜費'] },
  { key: 'remoteAreaAllowance', labels: ['僻地津貼'] },
  { key: 'fieldAllowance', labels: ['外勤津貼'] },
  { key: 'dangerAllowance', labels: ['危險津貼'] },
  { key: 'housingElectricAllowance', labels: ['房電津貼'] }
];

var BONUS_INCOME_DEFS = [
  { key: 'performanceAssessmentBonus', labels: ['考績獎金'] },
  { key: 'nonLeaveOvertimeBonus', labels: ['不休假出勤加班費'] },
  { key: 'seniorityBonus', labels: ['久任獎金'] },
  { key: 'attendanceBonus', labels: ['全勤獎金'] },
  { key: 'productionBonus', labels: ['生產獎金'] },
  { key: 'workBonusColumn', labels: ['工作獎金'] },
  { key: 'otherBonus', labels: ['其他獎金'] },
  { key: 'otherIncome', labels: ['其他收入'] },
  { key: 'otherAllowance', labels: ['其他津貼'] },
  { key: 'performanceBonus', labels: ['績效獎金'] },
  { key: 'grossSubtotal', labels: ['應發小計'] }
];

var FIRST_DEDUCTION_DEFS = [
  { key: 'withholdingTax', labels: ['暫扣所得稅'] },
  { key: 'laborInsurance', labels: ['公勞保費'] },
  { key: 'groupLifeInsurance', labels: ['團體壽險'] },
  { key: 'otherLifeInsurance', labels: ['其他壽險'] },
  { key: 'mutualAidDeduction', labels: ['互助金扣款'] },
  { key: 'welfareStoreDeduction', labels: ['福利社扣款'] },
  { key: 'unionDeduction', labels: ['工會扣款'] },
  { key: 'fuelDeduction', labels: ['燃料費扣款'] },
  { key: 'mealTicketDeduction', labels: ['餐券扣款'] },
  { key: 'excessLeaveDeduction', labels: ['超假扣款'] },
  { key: 'healthInsurance', labels: ['健保保費'] },
  { key: 'voluntaryLaborPension', labels: ['勞退自提'] }
];

var SECOND_DEDUCTION_DEFS = [
  { key: 'dormitoryFee', labels: ['宿舍使用費'] },
  { key: 'transportationFee', labels: ['交通費'] },
  { key: 'unionMembershipFee', labels: ['工會會費'] },
  { key: 'companyHousingLoan', labels: ['公司住貸扣款'] },
  { key: 'bankHousingLoan', labels: ['銀行住貸扣款'] },
  { key: 'utilitiesDeduction', labels: ['水電費扣款'] },
  { key: 'additionalDeduction', labels: ['補扣款'] },
  { key: 'otherDeductionCells', labels: ['其他扣款'], multiple: true },
  { key: 'unionCasualtyMutualAid', labels: ['工會傷亡互助'] },
  { key: 'welfareFundDeduction', labels: ['福利金扣款'] },
  { key: 'deductionSubtotal', labels: ['代扣款小計'] }
];

var ADVANCE_DEFS = [
  { key: 'generalAdvance', labels: ['借支'] },
  { key: 'medicalAdvance', labels: ['醫藥借支'] },
  { key: 'educationAdvance', labels: ['教育借支'] },
  { key: 'marriageAdvance', labels: ['結婚借支'] },
  { key: 'birthAdvance', labels: ['生育借支'] },
  { key: 'medicalTreatmentAdvance', labels: ['疾病醫療借支'] },
  { key: 'familyDeathAdvance', labels: ['眷屬亡故借支'] },
  { key: 'otherAdvance', labels: ['其他借支'] },
  { key: 'nonPayrollAdvanceSubtotal', labels: ['不併薪借支小計'] },
  { key: 'combinedAdvanceSubtotal', labels: ['併薪借支小計'] }
];

var ADVANCE_DEDUCTION_DEFS = [
  { key: 'advanceDeductionSubtotal', labels: ['借支扣款小計'] }
];

var ADVANCE_BALANCE_DEFS = [
  { key: 'netPay', labels: ['實發薪津'] }
];

function parseGroup_(rows, lines, definitions) {
  var result = { values: {}, _matchedLabels: 0, _source: 'unmatched', _warnings: [] };
  var best = null;

  // 第一優先：Google 文件轉換後仍保留的表格欄位。
  for (var i = 0; i < rows.length; i++) {
    var cells = rows[i] || [];
    if (!cells.length) continue;
    var mapping = mapHeaderCells_(cells, definitions);
    var score = mapping.filter(function(x) { return x !== null; }).length;
    if (score < 2) continue;
    var valueRow = findNumericRowAfter_(rows, i, mapping);
    if (!valueRow) continue;
    if (!best || score > best.score) best = { mapping: mapping, valueRow: valueRow, score: score, rowIndex: i };
  }

  // 第二優先：Google 文件純文字的欄距列。只在欄位數可配對時採用。
  if (!best) {
    var lineRows = lines.map(function(line) { return splitLineCells_(line); });
    for (var j = 0; j < lineRows.length; j++) {
      var lineMapping = mapHeaderCells_(lineRows[j], definitions);
      var lineScore = lineMapping.filter(function(x) { return x !== null; }).length;
      if (lineScore < 3) continue;
      var lineValueRow = findNumericRowAfter_(lineRows, j, lineMapping);
      if (!lineValueRow) continue;
      if (!best || lineScore > best.score) best = { mapping: lineMapping, valueRow: lineValueRow, score: lineScore, rowIndex: j };
    }
  }

  if (!best) return result;
  var vals = best.valueRow.cells;
  for (var c = 0; c < best.mapping.length; c++) {
    var def = best.mapping[c];
    if (!def) continue;
    var amount = parseMoney_(vals[c]);
    if (amount === null) continue;
    if (def.multiple) {
      if (!Array.isArray(result.values[def.key])) result.values[def.key] = [];
      result.values[def.key].push(amount);
    } else {
      result.values[def.key] = amount;
    }
  }
  result._matchedLabels = best.score;
  result._source = best.valueRow.source;
  if (best.score < Math.min(4, definitions.length)) result._warnings.push('表格欄位配對數較少。');
  return result;
}

function mapHeaderCells_(cells, definitions) {
  var mapping = [];
  for (var i = 0; i < cells.length; i++) {
    var header = normalizeHeader_(cells[i]);
    var matched = null;
    var matchedLength = -1;
    if (header) {
      definitions.forEach(function(def) {
        (def.labels || []).forEach(function(label) {
          var alias = normalizeHeader_(label);
          if (!alias) return;
          if (header === alias || (alias.length >= 3 && header.indexOf(alias) >= 0)) {
            if (alias.length > matchedLength) {
              matched = def;
              matchedLength = alias.length;
            }
          }
        });
      });
    }
    mapping.push(matched);
  }
  return mapping;
}

function findNumericRowAfter_(rows, headerIndex, mapping) {
  var maxIndex = mapping.reduce(function(last, def, index) { return def ? index : last; }, -1);
  if (maxIndex < 0) return null;
  var mappedCount = mapping.filter(function(x) { return x !== null; }).length;
  for (var offset = 1; offset <= 5 && headerIndex + offset < rows.length; offset++) {
    var candidate = rows[headerIndex + offset] || [];
    if (candidate.length <= maxIndex) continue;
    var numericCount = 0;
    for (var i = 0; i <= maxIndex; i++) {
      if (mapping[i] && parseMoney_(candidate[i]) !== null) numericCount++;
    }
    if (numericCount >= Math.min(3, mappedCount)) {
      return { cells: candidate, source: 'row_' + (headerIndex + offset) };
    }
  }
  return null;
}

function valueFromGroup_(group, key) {
  if (!group || !group.values) return null;
  var value = group.values[key];
  if (Array.isArray(value)) return value.length ? value[0] : null;
  return isFiniteNumber_(value) ? value : null;
}

function normalizeHeader_(value) {
  return String(value || '').replace(/[\s　\r\n:：、，,。．.（）()]/g, '');
}

function applySectionFallbacks_(fields, lines) {
  var basicRange = findSectionLines_(lines, /薪給/, /考績獎金/);
  if (basicRange) {
    var basicLine = findBestNumericLine_(basicRange, 7);
    if (basicLine) {
      var nums = basicLine.numbers;
      var hasNonShiftNight = /非輪班|非輪/.test(basicRange.join('')); 
      var keys;
      if (nums.length === 12) {
        keys = ['salary', 'backPay', 'dutyFee', 'overtimeFee', 'mealAllowance', 'nightMealFee', 'nightMealNonShiftFee', 'nightDutyFee', 'remoteAreaAllowance', 'fieldAllowance', 'dangerAllowance', 'housingElectricAllowance'];
      } else if (nums.length === 11 && hasNonShiftNight) {
        keys = ['salary', 'backPay', 'dutyFee', 'overtimeFee', 'mealAllowance', 'nightMealFee', 'nightMealNonShiftFee', 'remoteAreaAllowance', 'fieldAllowance', 'dangerAllowance', 'housingElectricAllowance'];
      } else if (nums.length === 11) {
        keys = ['salary', 'backPay', 'dutyFee', 'overtimeFee', 'mealAllowance', 'nightMealFee', 'nightDutyFee', 'remoteAreaAllowance', 'fieldAllowance', 'dangerAllowance', 'housingElectricAllowance'];
      }
      if (keys && keys.length === nums.length) {
        fields.basicIncome.values = mapNumericKeys_(keys, nums);
        fields.basicIncome._matchedLabels = keys.length;
        fields.basicIncome._source = 'section_numeric_row';
      }
    }
  }

  var bonusRange = findSectionLines_(lines, /考績獎金/, /暫扣所得/);
  if (bonusRange) {
    var bonusLine = findBestNumericLine_(bonusRange, 8);
    if (bonusLine && bonusLine.numbers.length === 11) {
      var bonusKeys = ['performanceAssessmentBonus', 'nonLeaveOvertimeBonus', 'seniorityBonus', 'attendanceBonus', 'productionBonus', 'workBonusColumn', 'otherBonus', 'otherIncome', 'otherAllowance', 'performanceBonus', 'grossSubtotal'];
      fields.bonusIncome.values = mapNumericKeys_(bonusKeys, bonusLine.numbers);
      fields.bonusIncome._matchedLabels = bonusKeys.length;
      fields.bonusIncome._source = 'section_numeric_row';
    }
  }

  var firstDeductionRange = findSectionLines_(lines, /暫扣所得/, /宿舍使用/);
  if (firstDeductionRange) {
    var firstDeductionLine = findBestNumericLine_(firstDeductionRange, 8);
    if (firstDeductionLine && firstDeductionLine.numbers.length === 12) {
      var firstKeys = ['withholdingTax', 'laborInsurance', 'groupLifeInsurance', 'otherLifeInsurance', 'mutualAidDeduction', 'welfareStoreDeduction', 'unionDeduction', 'fuelDeduction', 'mealTicketDeduction', 'excessLeaveDeduction', 'healthInsurance', 'voluntaryLaborPension'];
      fields.firstDeductions.values = mapNumericKeys_(firstKeys, firstDeductionLine.numbers);
      fields.firstDeductions._matchedLabels = firstKeys.length;
      fields.firstDeductions._source = 'section_numeric_row';
    }
  }

  var secondDeductionRange = findSectionLines_(lines, /宿舍使用/, /借支/);
  if (secondDeductionRange) {
    var secondDeductionLine = findBestNumericLine_(secondDeductionRange, 8);
    if (secondDeductionLine && secondDeductionLine.numbers.length === 12) {
      var secondKeys = ['dormitoryFee', 'transportationFee', 'unionMembershipFee', 'companyHousingLoan', 'bankHousingLoan', 'utilitiesDeduction', 'additionalDeduction', 'otherDeductionPrimary', 'otherDeductionSecondary', 'unionCasualtyMutualAid', 'welfareFundDeduction', 'deductionSubtotal'];
      fields.secondDeductions.values = mapNumericKeys_(secondKeys, secondDeductionLine.numbers);
      fields.secondDeductions._matchedLabels = secondKeys.length;
      fields.secondDeductions._source = 'section_numeric_row';
    }
  }

  var advanceRange = findSectionLines_(lines, /借支/, /本期扣款/);
  if (advanceRange) {
    var advanceLine = findBestNumericLine_(advanceRange, 7);
    if (advanceLine && advanceLine.numbers.length === 10) {
      var advanceKeys = ['generalAdvance', 'medicalAdvance', 'educationAdvance', 'marriageAdvance', 'birthAdvance', 'medicalTreatmentAdvance', 'familyDeathAdvance', 'otherAdvance', 'nonPayrollAdvanceSubtotal', 'combinedAdvanceSubtotal'];
      fields.advances.values = mapNumericKeys_(advanceKeys, advanceLine.numbers);
      fields.advances._matchedLabels = advanceKeys.length;
      fields.advances._source = 'section_numeric_row';
    } else if (advanceLine && advanceLine.numbers.length === 9) {
      // 你提供的 01／02 樣本中，最前方「借支」金額格為空白，後續 9 格有數字。
      // 空白格保留 null，不把它擅自當成 0。
      var advanceKeysWithoutBlankGeneral = ['medicalAdvance', 'educationAdvance', 'marriageAdvance', 'birthAdvance', 'medicalTreatmentAdvance', 'familyDeathAdvance', 'otherAdvance', 'nonPayrollAdvanceSubtotal', 'combinedAdvanceSubtotal'];
      fields.advances.values = mapNumericKeys_(advanceKeysWithoutBlankGeneral, advanceLine.numbers);
      fields.advances._matchedLabels = advanceKeysWithoutBlankGeneral.length;
      fields.advances._source = 'section_numeric_row_with_blank_general_advance';
    }
  }

  // 本期借支扣款的合計只取「借支扣款小計」標籤後方數字列的末筆，不自行加總欄位。
  var loanSubtotal = findAmountNearAnchor_(lines, /借支扣款小計/, 6, 'last');
  if (loanSubtotal === null) {
    var loanDeductionRange = findSectionLines_(lines, /本期扣款/, /借支餘欠|實發薪津/);
    var loanDeductionLine = loanDeductionRange ? findBestNumericLine_(loanDeductionRange, 1) : null;
    if (loanDeductionLine && loanDeductionLine.numbers.length) {
      loanSubtotal = loanDeductionLine.numbers[loanDeductionLine.numbers.length - 1];
    }
  }
  if (loanSubtotal !== null) fields.advanceDeductions.values.loanDeductionSubtotal = loanSubtotal;
}

function findSectionLines_(lines, startRegex, endRegex) {
  var start = -1;
  for (var i = 0; i < lines.length; i++) {
    if (startRegex.test(lines[i])) { start = i; break; }
  }
  if (start < 0) return null;
  var end = lines.length;
  for (var j = start + 1; j < lines.length; j++) {
    if (endRegex.test(lines[j])) { end = j; break; }
  }
  return lines.slice(start, end);
}

function findBestNumericLine_(sectionLines, minCount) {
  var best = null;
  (sectionLines || []).forEach(function(line, index) {
    var nums = extractNumbers_(line);
    if (nums.length < minCount) return;
    if (!best || nums.length > best.numbers.length) best = { line: line, numbers: nums, index: index };
  });
  return best;
}

function mapNumericKeys_(keys, numbers) {
  var result = {};
  keys.forEach(function(key, index) { result[key] = numbers[index]; });
  return result;
}

function parseEmployeeInfo_(text) {
  var source = String(text || '');
  var info = {
    department: null,
    serviceCenter: null,
    employeeName: null,
    employeeCode: null,
    employeeNumber: null,
    grade: null,
    overtimeHours: null,
    yearRoc: null,
    month: null
  };
  var firstLine = source.split(/\r?\n/)[0] || '';
  var department = firstLine.match(/部門\s*[:：]\s*(.*?)(?:\s{2,}|姓名|\d{2,3}\s*年)/);
  if (department) info.department = department[1].trim();
  var center = firstLine.match(/(台南供油服務中心|[^\s]{2,12}供油服務中心)/);
  if (center) info.serviceCenter = center[1];
  var name = firstLine.match(/姓名\s*[:：]\s*(.*?)\s+\d{2,3}\s*年/);
  if (name) info.employeeName = name[1].trim();
  var code = source.match(/\b(D\d{5,})\b/);
  if (code) info.employeeCode = code[1];
  var staffLine = source.match(/\bD\d{5,}\s+(\d{5,})\s+(E\d{4,})\s+([0-9]+(?:\.[0-9]+)?)/i);
  if (staffLine) {
    info.employeeNumber = staffLine[1];
    info.grade = staffLine[2];
    info.overtimeHours = Number(staffLine[3]);
  } else {
    var number = source.match(/人員編\s*號?[\s\S]{0,50}?(\d{5,})/);
    if (number) info.employeeNumber = number[1];
    var overtime = source.match(/加班時數[^\r\n]*[\r\n]+[^\r\n]*?([0-9]+(?:\.[0-9]+)?)/);
    if (overtime) info.overtimeHours = Number(overtime[1]);
  }
  var date = source.match(/(\d{2,3})\s*年\s*(\d{1,2})\s*月/);
  if (date) {
    info.yearRoc = Number(date[1]);
    info.month = Number(date[2]);
  }
  var grade = source.match(/\b(E\d{4,})\b/i);
  if (grade) info.grade = grade[1];
  return info;
}

function parseTaxBlock_(lines) {
  var result = { fixedIncome: null, nonFixedIncome: null, taxableSubtotal: null, matched: false };
  var index = -1;
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].indexOf('應稅薪資所得') >= 0) { index = i; break; }
  }
  if (index < 0) return result;
  for (var j = index + 1; j < Math.min(lines.length, index + 9); j++) {
    var nums = extractNumbers_(lines[j]);
    if (nums.length >= 3) {
      result.fixedIncome = nums[nums.length - 3];
      result.nonFixedIncome = nums[nums.length - 2];
      result.taxableSubtotal = nums[nums.length - 1];
      result.matched = true;
      return result;
    }
  }
  return result;
}

function parseRetirementBlock_(lines) {
  var result = { joinDate: null, monthlyInsuredSalary: null, employerRate: null, employerContribution: null, matched: false };
  var index = -1;
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].indexOf('勞退新制公司提繳') >= 0) { index = i; break; }
  }
  if (index < 0) return result;
  for (var j = index + 1; j < Math.min(lines.length, index + 8); j++) {
    var nums = extractNumbers_(lines[j]);
    if (nums.length >= 4) {
      result.joinDate = String(nums[0]);
      result.monthlyInsuredSalary = nums[1];
      result.employerRate = nums[2];
      result.employerContribution = nums[3];
      result.matched = true;
      return result;
    }
  }
  return result;
}

function parseOtherDeductionDetails_(lines) {
  var details = [];
  lines.forEach(function(line) {
    var normalized = normalizeDigits_(line);
    var match = normalized.match(/^\s*(\d{3})\s+其他扣款\s+(?:\d{1,3}\s+)?(.*?)\s+([\d,]+)\s+([A-Z]\d{2})\b/i);
    if (!match) return;
    details.push({
      itemCode: match[1],
      itemName: '其他扣款',
      description: String(match[2] || '').trim(),
      amount: Number(match[3].replace(/,/g, '')),
      remittanceUnit: match[4]
    });
  });
  return details;
}

function parseBonusDetails_(text) {
  var compact = normalizeDigits_(text).replace(/[\s　]+/g, '');
  var details = [];
  var leave = compact.match(/休假補助(\d+(?:\.\d+)?天)?([\d,]+)元/);
  if (leave) details.push({ type: '休假補助', quantity: leave[1] || null, amount: Number(leave[2].replace(/,/g, '')), sourceText: '休假補助' + (leave[1] || '') + leave[2] + '元', taxableCategory: '待依公司應稅統計核對' });
  var work = compact.match(/獎工(\d+(?:\.\d+)?(?:小時|時))?([\d,]+)元/);
  if (work) details.push({ type: '獎工', quantity: work[1] || null, amount: Number(work[2].replace(/,/g, '')), sourceText: '獎工' + (work[1] || '') + work[2] + '元', taxableCategory: '待依公司應稅統計核對' });
  return details;
}

function findAmountNearAnchor_(lines, anchorRegex, maxLines, pick) {
  for (var i = 0; i < lines.length; i++) {
    if (!anchorRegex.test(lines[i])) continue;
    var collected = [];
    for (var j = i; j < Math.min(lines.length, i + maxLines + 1); j++) {
      var nums = extractNumbers_(lines[j]);
      if (j === i && nums.length === 0) continue;
      if (j > i && nums.length) collected = collected.concat(nums);
      else if (j === i && nums.length) collected = collected.concat(nums);
      if (collected.length >= 1 && j > i) break;
    }
    if (collected.length) return pick === 'first' ? collected[0] : collected[collected.length - 1];
  }
  return null;
}

function calculateShiftIncome_(fields) {
  var basic = fields.basicIncome && fields.basicIncome.values ? fields.basicIncome.values : {};
  var bonusDetails = fields.bonusDetails || [];
  var workBonus = 0;
  var workBonusDetailFound = false;
  bonusDetails.forEach(function(item) {
    if (item.type === '獎工' && isFiniteNumber_(item.amount)) {
      workBonus += item.amount;
      workBonusDetailFound = true;
    }
  });
  var otherBonusValue = fields.bonusIncome && fields.bonusIncome.values ? fields.bonusIncome.values.otherBonus : null;
  var workBonusKnown = workBonusDetailFound || otherBonusValue === 0;
  var overtime = isFiniteNumber_(basic.overtimeFee) ? basic.overtimeFee : null;
  var night = isFiniteNumber_(basic.nightMealFee) ? basic.nightMealFee : null;
  var danger = isFiniteNumber_(basic.dangerAllowance) ? basic.dangerAllowance : null;
  var available = [overtime, night, danger].filter(function(x) { return isFiniteNumber_(x); }).length;
  return {
    overtimeFee: overtime,
    nightMealFee: night,
    dangerAllowance: danger,
    workBonus: workBonusKnown ? workBonus : null,
    total: available === 3 && workBonusKnown ? overtime + night + danger + workBonus : null,
    parsedCoreItems: available,
    complete: available === 3 && workBonusKnown
  };
}

function buildDocumentAudit_(fields) {
  var gross = fields.grossSubtotal;
  var deductions = fields.deductionSubtotal;
  var loanDeduction = fields.loanDeductionSubtotal;
  var net = fields.netPay;
  var computedNet = null;
  if (isFiniteNumber_(gross) && isFiniteNumber_(deductions)) {
    computedNet = gross - deductions - (isFiniteNumber_(loanDeduction) ? loanDeduction : 0);
  }
  var netMatches = isFiniteNumber_(computedNet) && isFiniteNumber_(net) ? computedNet === net : null;
  var taxPlusUntaxed = isFiniteNumber_(fields.taxableSubtotal) && isFiniteNumber_(fields.untaxedIncome)
    ? fields.taxableSubtotal + fields.untaxedIncome : null;
  var taxMatches = isFiniteNumber_(taxPlusUntaxed) && isFiniteNumber_(gross) ? taxPlusUntaxed === gross : null;
  return {
    computedNetPay: computedNet,
    netPayMatches: netMatches,
    taxablePlusUntaxed: taxPlusUntaxed,
    taxablePlusUntaxedMatches: taxMatches,
    checkedAtTaipei: nowTaipei_()
  };
}

// -----------------------------------------------------------------------------
// 新增 PDF 批次解析（所有年度共用同一份主 JSON）
// -----------------------------------------------------------------------------

function syncPdfsBatch_(payload, trustedYearFolderInfo) {
  var ids = Array.isArray(payload.fileIds) ? payload.fileIds.map(function(x) { return String(x || '').trim(); }).filter(Boolean) : [];
  var batchSize = Math.max(1, Math.min(APP_CONFIG.MAX_BATCH_SIZE, Number(payload.batchSize || APP_CONFIG.DEFAULT_BATCH_SIZE)));
  ids = uniqueStrings_(ids).slice(0, batchSize);
  if (!ids.length) throw new Error('請提供要解析的 fileIds。');

  // 後端佇列可在單次觸發器中共用已驗證的年度資料夾清單；外部 API 無法傳入此內部參數。
  var yearFolderInfo = trustedYearFolderInfo || listYearFolders_();
  if ((yearFolderInfo.duplicateYearFolders || []).length) {
    throw new Error('年度資料夾有重複，為避免錯誤歸類及重複計薪，暫停匯入：' + yearFolderInfo.duplicateYearFolders.map(function(x) { return x.folderName; }).join('、'));
  }
  // 缺少年份只代表該年度無法讀取，不阻止其他已存在年度的 PDF 匯入。
  var master = readMasterJson_() || createEmptyMaster_();
  var existingById = indexDocumentsByFileId_(master.documents || []);
  var allowedFolders = yearFolderInfo.years.map(function(item) { return { id: item.folderId, name: item.folderName, yearRoc: item.yearRoc }; });
  var allowedParentIds = {};
  allowedFolders.forEach(function(folder) { allowedParentIds[folder.id] = folder; });

  // 先確認本次要求的檔案確實位於指定薪津 PDF 資料夾，並且符合固定檔名。
  var candidateFiles = [];
  var skipped = [];
  ids.forEach(function(fileId) {
    var existingRecord = existingById[fileId];
    var explicitlyRetryFailed = payload.retryFailed === true && existingRecord && existingRecord.status === 'parse_failed';
    if (existingRecord && !explicitlyRetryFailed) {
      skipped.push({ fileId: fileId, reason: 'already_processed', message: '此 PDF 已有處理紀錄；只有佇列明確標示為手動重試的 parse_failed 紀錄才會重新處理。' });
      return;
    }
    var meta = Drive.Files.get(fileId, { fields: 'id,name,mimeType,parents,webViewLink', supportsAllDrives: true });
    if (!isPdfDriveFile_(meta)) throw new Error('檔案不是 PDF：' + meta.name);
    var nameInfo = parsePayrollFilename_(meta.name);
    if (!nameInfo) throw new Error('PDF 檔名不符合西元 YYYYMM01／02 或民國 YYMM01／02、YYYMM01／02中油薪津表.pdf 規則，或早於民國97年01月：' + meta.name);
    var parent = null;
    (meta.parents || []).some(function(parentId) {
      if (allowedParentIds[parentId]) { parent = allowedParentIds[parentId]; return true; }
      return false;
    });
    if (!parent) throw new Error('指定 PDF 不在設定的薪津資料夾內：' + meta.name);
    if (parent.yearRoc && parent.yearRoc !== nameInfo.yearRoc) {
      throw new Error('PDF 年度與所在年度資料夾不一致：' + meta.name + '／' + parent.name);
    }
    candidateFiles.push({
      id: meta.id,
      name: meta.name,
      mimeType: meta.mimeType,
      webViewLink: meta.webViewLink || ('https://drive.google.com/file/d/' + meta.id + '/view'),
      sourceFolderId: parent.id,
      sourceFolderName: parent.name,
      yearAD: nameInfo.yearAD,
      yearRoc: nameInfo.yearRoc,
      month: nameInfo.month,
      documentType: nameInfo.documentType,
      documentKey: nameInfo.documentKey,
      autoRetryCount: existingRecord ? Number(existingRecord.autoRetryCount || 0) + 1 : 0
    });
  });

  // 不能讓同月份、同類型的重複 PDF 被加總兩次。
  var documentKeys = {};
  (master.documents || []).forEach(function(doc) {
    if (doc && doc.documentKey) documentKeys[doc.documentKey] = doc.source ? doc.source.fileId : doc.documentKey;
  });
  var seenInBatch = {};
  var validCandidates = [];
  candidateFiles.forEach(function(file) {
    var existingForKey = documentKeys[file.documentKey];
    if (existingForKey && existingForKey !== file.id) {
      skipped.push({ fileId: file.id, fileName: file.name, reason: 'duplicate_document_key', message: '主 JSON 已有同月份、同類型的不同 PDF，為避免重複計薪，本次跳過。' });
      return;
    }
    if (seenInBatch[file.documentKey]) {
      skipped.push({ fileId: file.id, fileName: file.name, reason: 'duplicate_in_batch', message: '本批次有相同月份、同類型的另一份 PDF，本次跳過。' });
      return;
    }
    seenInBatch[file.documentKey] = true;
    validCandidates.push(file);
  });

  var newDocuments = [];
  var failures = [];
  validCandidates.forEach(function(file) {
    try {
      var record = parsePayrollPdf_(file);
      newDocuments.push(record);
    } catch (err) {
      var failedRecord = buildFailedDocumentRecord_(file, err);
      newDocuments.push(failedRecord);
      failures.push({ fileId: file.id, fileName: file.name, error: String(err && err.message ? err.message : err) });
    }
  });

  return {
    newDocuments: newDocuments,
    processedCount: newDocuments.length,
    parsedCount: newDocuments.filter(function(d) { return d.status !== 'parse_failed'; }).length,
    failedCount: failures.length,
    failures: failures,
    skipped: skipped,
    batchCompletedAtTaipei: nowTaipei_(),
    timezone: APP_CONFIG.TIMEZONE,
    nextStep: '舊版相容介面；新批次解析由後端 PDF 佇列直接寫入雲端主 JSON。'
  };
}

// -----------------------------------------------------------------------------
// 後端 PDF 排程佇列：執行不依賴前端頁面，結果直接寫入雲端主 JSON
// -----------------------------------------------------------------------------

function findPdfQueueFile_() {
  var folder = DriveApp.getFolderById(APP_CONFIG.JSON_FOLDER_ID);
  var files = folder.getFilesByName(PDF_QUEUE_FILE_NAME);
  var found = [];
  while (files.hasNext()) found.push(files.next());
  if (found.length > 1) throw new Error('JSON 備份資料夾內有多份同名 PDF 解析佇列檔，為避免讀寫錯誤已停止。');
  return found.length ? found[0] : null;
}

function readPdfQueue_() {
  var file = findPdfQueueFile_();
  if (!file) return null;
  var raw = file.getBlob().getDataAsString('UTF-8');
  var queue;
  try { queue = JSON.parse(raw); }
  catch (err) { throw new Error('PDF 解析佇列 JSON 無法讀取，為避免遺失進度已停止：' + err.message); }
  if (!queue || queue.queueType !== 'honghe-payroll-pdf-queue' || !Array.isArray(queue.files)) {
    throw new Error('PDF 解析佇列格式不正確，請先下載檢查，不會自動覆寫。');
  }
  return queue;
}

function writePdfQueue_(queue) {
  queue.updatedAtTaipei = nowTaipei_();
  var content = JSON.stringify(queue);
  var file = findPdfQueueFile_();
  if (file) file.setContent(content);
  else file = DriveApp.getFolderById(APP_CONFIG.JSON_FOLDER_ID).createFile(Utilities.newBlob(content, JSON_MIME, PDF_QUEUE_FILE_NAME));
  var saved = file.getBlob().getDataAsString('UTF-8');
  if (saved !== content) throw new Error('PDF 解析佇列寫入後驗證不一致。');
  return file;
}

function pdfQueueIsActive_(queue) {
  return !!queue && (queue.status === 'queued' || queue.status === 'running');
}

function removePdfQueueTriggers_() {
  ScriptApp.getProjectTriggers().forEach(function(trigger) {
    if (trigger.getHandlerFunction && trigger.getHandlerFunction() === 'processPdfQueueTrigger_') {
      ScriptApp.deleteTrigger(trigger);
    }
  });
}

function ensurePdfQueueTriggers_() {
  // 每次建立／恢復佇列時先清除舊觸發器，確保只有一組固定排程。
  removePdfQueueTriggers_();
  ScriptApp.newTrigger('processPdfQueueTrigger_').timeBased().everyMinutes(5).create();
  // 另設一次性快速啟動，讓首次執行不必等滿5分鐘；之後由每5分鐘觸發器接續。
  ScriptApp.newTrigger('processPdfQueueTrigger_').timeBased().after(1000).create();
}

function queueStatusSummary_(queue) {
  if (!queue) return { found: false, status: 'idle', message: '目前沒有後端解析佇列。' };
  return {
    found: true,
    queueId: queue.queueId || '',
    status: queue.status || 'unknown',
    total: Number(queue.total || (queue.files || []).length),
    nextIndex: Number(queue.nextIndex || 0),
    processedCount: Number(queue.processedCount || 0),
    parsedCount: Number(queue.parsedCount || 0),
    needsReviewCount: Number(queue.needsReviewCount || 0),
    failedCount: Number(queue.failedCount || 0),
    skippedCount: Number(queue.skippedCount || 0),
    currentFileName: queue.currentFileName || '',
    lastError: queue.lastError || '',
    errors: (queue.errors || []).slice(-8),
    startedAtTaipei: queue.startedAtTaipei || null,
    updatedAtTaipei: queue.updatedAtTaipei || null,
    completedAtTaipei: queue.completedAtTaipei || null,
    masterRevision: Number(queue.masterRevision || 0),
    consecutiveConversionFailures: Number(queue.consecutiveConversionFailures || 0),
    message: queue.status === 'completed' ? '後端 PDF 解析已全部完成。' :
      queue.status === 'paused' ? '連續發生 PDF 轉換錯誤，已暫停佇列；可在確認錯誤原因後繼續。' :
      queue.status === 'error' ? '後端解析佇列發生系統錯誤。' : '後端排程解析正在執行或等待下一次排程。'
  };
}

function getPdfQueueStatus_() {
  return queueStatusSummary_(readPdfQueue_());
}

function startPdfQueue_(payload) {
  payload = payload || {};
  var rawFiles = Array.isArray(payload.files) ? payload.files : [];
  if (!rawFiles.length) throw new Error('沒有提供待解析 PDF。');
  if (rawFiles.length > 1000) throw new Error('單次佇列最多接受1000份 PDF，請分次啟動。');

  var files = [];
  var seen = {};
  rawFiles.forEach(function(item) {
    var fileId = String(item && (item.fileId || item.id) || '').trim();
    if (!fileId || seen[fileId]) return;
    seen[fileId] = true;
    files.push({
      fileId: fileId,
      fileName: String(item.fileName || item.name || fileId),
      retryFailed: item.retryExistingFailed === true || item.retryFailed === true,
      state: 'queued',
      error: ''
    });
  });
  if (!files.length) throw new Error('待解析 PDF 清單沒有有效的 fileId。');

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) throw new Error('目前另一項後端作業正在執行，請稍後再啟動 PDF 解析。');
  try {
    var previous = readPdfQueue_();
    if (pdfQueueIsActive_(previous)) {
      var active = queueStatusSummary_(previous);
      active.alreadyRunning = true;
      return active;
    }
    var queue = {
      queueType: 'honghe-payroll-pdf-queue',
      queueVersion: 1,
      queueId: Utilities.getUuid(),
      status: 'queued',
      createdAtTaipei: nowTaipei_(),
      startedAtTaipei: null,
      updatedAtTaipei: nowTaipei_(),
      completedAtTaipei: null,
      total: files.length,
      nextIndex: 0,
      processedCount: 0,
      parsedCount: 0,
      needsReviewCount: 0,
      failedCount: 0,
      skippedCount: 0,
      consecutiveConversionFailures: 0,
      currentFileId: '',
      currentFileName: '',
      lastError: '',
      errors: [],
      masterRevision: Number((readMasterJson_() || {}).revision || 0),
      files: files
    };
    writePdfQueue_(queue);
    try {
      ensurePdfQueueTriggers_();
    } catch (triggerError) {
      queue.status = 'error';
      queue.lastError = '無法建立 GAS 時間觸發器：' + String(triggerError && triggerError.message ? triggerError.message : triggerError) + '。請在 Apps Script 編輯器手動執行 authorizePdfQueueAutomation() 完成授權後重新啟動。';
      writePdfQueue_(queue);
      throw new Error(queue.lastError);
    }
    return queueStatusSummary_(queue);
  } finally {
    lock.releaseLock();
  }
}

function resumePdfQueue_() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) throw new Error('目前另一項後端作業正在執行，請稍後再試。');
  try {
    var queue = readPdfQueue_();
    if (!queue || queue.status !== 'paused') throw new Error('目前沒有可繼續的暫停佇列。');
    queue.status = 'queued';
    queue.lastError = '';
    queue.consecutiveConversionFailures = 0;
    writePdfQueue_(queue);
    ensurePdfQueueTriggers_();
    return queueStatusSummary_(queue);
  } finally {
    lock.releaseLock();
  }
}

/** 在 Apps Script 編輯器手動執行一次，預先授權建立／刪除時間觸發器。 */
function authorizePdfQueueAutomation() {
  var trigger = ScriptApp.newTrigger('processPdfQueueTrigger_').timeBased().after(60000).create();
  ScriptApp.deleteTrigger(trigger);
  return { ok: true, message: '後端 PDF 排程觸發器權限已授權。' };
}

function savePdfQueueDocumentToMaster_(document) {
  // 只在實際寫入主 JSON 的短時間持有 ScriptLock，不把 OCR 等待時間也鎖住，
  // 讓使用者仍可在排程執行時查詢或手動備份雲端資料。
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) throw new Error('雲端主 JSON 正在備份，等待鎖定逾時；此份 PDF 會記錄錯誤，稍後可重新處理。');
  try {
    var cloud = readMasterJson_() || createEmptyMaster_();
    var incoming = createEmptyMaster_();
    incoming.documents = [document];
    incoming.lastPdfScanAtTaipei = nowTaipei_();
    var merged = mergeMasterData_(cloud, incoming);
    merged.revision = Number(cloud.revision || 0) + 1;
    merged.updatedAtTaipei = nowTaipei_();
    merged.lastCloudBackupAtTaipei = nowTaipei_();
    merged.lastBackupSource = 'backend_pdf_queue';
    var fileInfo = saveMasterJsonUnlocked_(merged);
    return { revision: merged.revision, documentCount: merged.documents.length, file: fileInfo };
  } finally {
    lock.releaseLock();
  }
}

function countQueueDocument_(queue, document, fallbackStatus) {
  var status = document && document.status || fallbackStatus || 'parse_failed';
  if (status === 'parsed') queue.parsedCount++;
  else if (status === 'needs_review') queue.needsReviewCount++;
  else if (status === 'parse_failed') queue.failedCount++;
  else queue.skippedCount++;
  return status;
}

/** 時間觸發器入口。每次最多執行3分30秒，保存游標後由下一次觸發器接續。 */
function processPdfQueueTrigger_(event) {
  // UserLock 只負責避免同一帳號的佇列工作重疊；主 JSON 寫入另短暫使用 ScriptLock。
  var lock = LockService.getUserLock();
  if (!lock.tryLock(5000)) return; // 避免同一佇列被重複觸發時並行解析
  var queue = null;
  var startedMs = new Date().getTime();
  try {
    queue = readPdfQueue_();
    if (!pdfQueueIsActive_(queue)) {
      removePdfQueueTriggers_();
      return;
    }
    queue.status = 'running';
    queue.startedAtTaipei = queue.startedAtTaipei || nowTaipei_();
    queue.lastError = '';
    writePdfQueue_(queue);
    // 每次觸發器只掃描一次年度根目錄，這份可信清單供該次執行的各 PDF 共用。
    var trustedYearFolderInfo = listYearFolders_();
    if ((trustedYearFolderInfo.duplicateYearFolders || []).length) {
      throw new Error('年度資料夾出現重複，為避免錯誤歸類及重複計薪，後端佇列已停止：' + trustedYearFolderInfo.duplicateYearFolders.map(function(x) { return x.folderName; }).join('、'));
    }

    while (queue.nextIndex < queue.total && new Date().getTime() - startedMs < PDF_QUEUE_MAX_RUNTIME_MS) {
      var item = queue.files[queue.nextIndex];
      queue.currentFileId = item.fileId;
      queue.currentFileName = item.fileName || item.fileId;

      // 若上次執行在「雲端主 JSON 已寫入、佇列游標尚未前進」的短暫空窗中遭中斷，
      // 成功紀錄可直接接續，不會重複 OCR；舊有 parse_failed 仍依原本的手動重試旗標處理。
      if (item.state === 'processing') {
        var recoveryMaster = readMasterJson_() || createEmptyMaster_();
        var recoveredDoc = indexDocumentsByFileId_(recoveryMaster.documents || [])[item.fileId];
        if (recoveredDoc && recoveredDoc.status !== 'parse_failed') {
          countQueueDocument_(queue, recoveredDoc);
          queue.processedCount++;
          queue.masterRevision = Number(recoveryMaster.revision || queue.masterRevision || 0);
          queue.nextIndex++;
          item.state = recoveredDoc.status;
          queue.currentFileId = '';
          queue.currentFileName = '';
          writePdfQueue_(queue);
          continue;
        }
      }

      item.state = 'processing';
      item.attemptStartedAtTaipei = nowTaipei_();
      writePdfQueue_(queue);
      var document = null;
      try {
        var result = syncPdfsBatch_({ fileIds: [item.fileId], batchSize: 1, retryFailed: item.retryFailed === true }, trustedYearFolderInfo);
        document = (result.newDocuments || [])[0] || null;
        if (document) {
          var saved = savePdfQueueDocumentToMaster_(document);
          queue.masterRevision = Number(saved.revision || queue.masterRevision || 0);
          item.state = document.status;
          item.error = document.status === 'parse_failed' ? (document.warnings || []).join('；') : '';
          var docStatus = countQueueDocument_(queue, document);
          var conversionCodes = ['DRIVE_V3_PDF_CONVERSION_FAILED', 'DRIVE_V3_INVALID_CONVERSION_RESULT', 'OCR_DOCUMENT_READ_FAILED'];
          if (docStatus === 'parse_failed' && conversionCodes.indexOf(String(document.errorCode || '')) >= 0) {
            queue.consecutiveConversionFailures++;
          } else {
            queue.consecutiveConversionFailures = 0;
          }
        } else {
          var latestMaster = readMasterJson_() || createEmptyMaster_();
          var existing = indexDocumentsByFileId_(latestMaster.documents || [])[item.fileId];
          if (existing) {
            item.state = existing.status || 'skipped';
            countQueueDocument_(queue, existing);
            queue.masterRevision = Number(latestMaster.revision || queue.masterRevision || 0);
          } else {
            item.state = 'error';
            item.error = (result.skipped || []).map(function(x) { return x.message || x.reason; }).join('；') || '後端未回傳解析紀錄。';
            queue.failedCount++;
            queue.errors.push({ fileId: item.fileId, fileName: item.fileName, error: item.error, atTaipei: nowTaipei_() });
          }
          queue.consecutiveConversionFailures = 0;
        }
      } catch (itemError) {
        item.state = 'error';
        item.error = String(itemError && itemError.message ? itemError.message : itemError);
        queue.failedCount++;
        queue.lastError = item.error;
        queue.errors.push({ fileId: item.fileId, fileName: item.fileName, error: item.error, atTaipei: nowTaipei_() });
        queue.consecutiveConversionFailures = 0;
      }

      queue.processedCount++;
      queue.nextIndex++;
      queue.currentFileId = '';
      queue.currentFileName = '';
      if (queue.errors.length > 30) queue.errors = queue.errors.slice(-30);
      if (queue.consecutiveConversionFailures >= PDF_QUEUE_MAX_CONSECUTIVE_CONVERSION_FAILURES) {
        queue.status = 'paused';
        queue.lastError = '連續 ' + PDF_QUEUE_MAX_CONSECUTIVE_CONVERSION_FAILURES + ' 份 PDF 發生轉換／文件讀取錯誤，已暫停後續解析，避免持續產生大量失敗紀錄。請檢查 PDF 診斷報告後，再按「繼續後端解析」。';
        writePdfQueue_(queue);
        removePdfQueueTriggers_();
        return;
      }
      writePdfQueue_(queue);
    }

    if (queue.nextIndex >= queue.total) {
      queue.status = 'completed';
      queue.completedAtTaipei = nowTaipei_();
      queue.currentFileId = '';
      queue.currentFileName = '';
      queue.lastError = queue.failedCount ? '佇列已完成，但有 ' + queue.failedCount + ' 份解析失敗或處理錯誤，請至 PDF 核對與處理查看。' : '';
      writePdfQueue_(queue);
      removePdfQueueTriggers_();
    } else {
      queue.status = 'queued';
      queue.currentFileId = '';
      queue.currentFileName = '';
      writePdfQueue_(queue);
    }
  } catch (err) {
    if (queue) {
      queue.status = 'error';
      queue.lastError = '後端佇列執行中斷：' + String(err && err.message ? err.message : err);
      queue.currentFileId = '';
      queue.currentFileName = '';
      try { writePdfQueue_(queue); } catch (writeError) { console.error(writeError); }
    }
    console.error(err && err.stack ? err.stack : err);
    removePdfQueueTriggers_();
  } finally {
    lock.releaseLock();
  }
}

function buildFailedDocumentRecord_(file, err) {
  return {
    documentKey: file.documentKey,
    yearRoc: file.yearRoc,
    yearAD: file.yearAD,
    month: file.month,
    documentType: file.documentType,
    autoRetryCount: Number(file.autoRetryCount || 0),
    source: {
      fileId: file.id,
      fileName: file.name,
      documentType: file.documentType,
      yearRoc: file.yearRoc,
      yearAD: file.yearAD,
      month: file.month,
      sourceFolderId: file.sourceFolderId || '',
      sourceFolderName: file.sourceFolderName || '',
      webViewLink: file.webViewLink || ''
    },
    parsedAtTaipei: nowTaipei_(),
    status: 'parse_failed',
    errorCode: err && err.code ? String(err.code) : 'PDF_PARSE_FAILED',
    errorStage: err && (err.code === 'DRIVE_V3_PDF_CONVERSION_FAILED' || err.code === 'DRIVE_V3_INVALID_CONVERSION_RESULT' || err.code === 'OCR_SOURCE_BLOB_INVALID' || err.code === 'OCR_DOCUMENT_READ_FAILED') ? 'drive_pdf_conversion_or_read' : 'pdf_parse',
    warnings: ['PDF 解析失敗：' + String(err && err.message ? err.message : err)],
    fields: null,
    audit: null,
    sourceDetails: null,
    rawText: ''
  };
}

/** 供日後修正解析器後手動重試失敗檔案；不會自動重讀正常舊 PDF。 */
function retryFailedPdf_(payload) {
  var fileId = String(payload.fileId || '').trim();
  if (!fileId) throw new Error('缺少 fileId。');
  var master = readMasterJson_() || createEmptyMaster_();
  var existing = indexDocumentsByFileId_(master.documents || [])[fileId];
  if (!existing) throw new Error('主 JSON 找不到這筆 PDF 的處理紀錄。');
  if (existing.status !== 'parse_failed' && payload.force !== true) {
    throw new Error('此 PDF 並非解析失敗紀錄；如確定要重試，請在 payload 設定 force=true。');
  }
  var meta = Drive.Files.get(fileId, { fields: 'id,name,mimeType,parents,webViewLink', supportsAllDrives: true });
  if (!isPdfDriveFile_(meta)) throw new Error('指定檔案不是 PDF（MIME 類型及副檔名皆不符合）。');
  var nameInfo = parsePayrollFilename_(meta.name);
  if (!nameInfo) throw new Error('PDF 檔名不符合規則。');
  var parentInfo = getAllowedSourceFolders_().filter(function(f) { return (meta.parents || []).indexOf(f.id) >= 0; })[0];
  if (!parentInfo) throw new Error('PDF 不在指定薪津資料夾內。');
  var file = {
    id: meta.id,
    name: meta.name,
    webViewLink: meta.webViewLink || ('https://drive.google.com/file/d/' + meta.id + '/view'),
    sourceFolderId: parentInfo.id,
    sourceFolderName: parentInfo.name,
    yearAD: nameInfo.yearAD,
    yearRoc: nameInfo.yearRoc,
    month: nameInfo.month,
    documentType: nameInfo.documentType,
    documentKey: nameInfo.documentKey,
    autoRetryCount: Number(existing.autoRetryCount || 0) + 1
  };
  try {
    return { document: parsePayrollPdf_(file), retriedAtTaipei: nowTaipei_() };
  } catch (err) {
    return { document: buildFailedDocumentRecord_(file, err), retriedAtTaipei: nowTaipei_() };
  }
}

// -----------------------------------------------------------------------------
// 單一主 JSON：民國97年01月起全部月份集中保存
// -----------------------------------------------------------------------------

function createEmptyMaster_() {
  return {
    appName: APP_CONFIG.APP_NAME,
    schemaVersion: APP_CONFIG.SCHEMA_VERSION,
    timezone: APP_CONFIG.TIMEZONE,
    startFrom: { yearRoc: APP_CONFIG.START_ROC_YEAR, month: APP_CONFIG.START_MONTH },
    revision: 0,
    createdAtTaipei: nowTaipei_(),
    updatedAtTaipei: nowTaipei_(),
    lastCloudBackupAtTaipei: null,
    lastPdfScanAtTaipei: null,
    documents: [],
    monthlySummary: [],
    annualSummary: [],
    statistics: { documentCount: 0, parsedCount: 0, needsReviewCount: 0, failedCount: 0 }
  };
}

function findMasterJsonFile_() {
  var folder = DriveApp.getFolderById(APP_CONFIG.JSON_FOLDER_ID);
  var files = folder.getFilesByName(APP_CONFIG.MASTER_JSON_FILE_NAME);
  var found = [];
  while (files.hasNext()) found.push(files.next());
  if (found.length > 1) {
    throw new Error('JSON 備份資料夾內有多份同名主 JSON，為避免選錯資料，請先人工保留一份「' + APP_CONFIG.MASTER_JSON_FILE_NAME + '」。');
  }
  return found.length ? found[0] : null;
}

function readMasterJson_() {
  var file = findMasterJsonFile_();
  if (!file) return null;
  var raw = file.getBlob().getDataAsString('UTF-8');
  var data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error('雲端主 JSON 無法解析，程式為避免覆蓋資料已停止：' + err.message);
  }
  validateMasterData_(data);
  return data;
}

function validateMasterData_(data) {
  if (!data || typeof data !== 'object') throw new Error('主 JSON 格式錯誤。');
  if (!Array.isArray(data.documents)) throw new Error('主 JSON 缺少 documents 陣列。');
  if (data.documents.length > 10000) throw new Error('主 JSON 文件數量超過安全上限，停止還原。');
  var seen = {};
  data.documents.forEach(function(doc) {
    if (!doc || !doc.source || !doc.source.fileId) throw new Error('主 JSON 含有缺少 source.fileId 的文件紀錄。');
    if (seen[doc.source.fileId]) throw new Error('主 JSON 有重複 PDF fileId：' + doc.source.fileId);
    seen[doc.source.fileId] = true;
    var roc = Number(doc.yearRoc || 0);
    var month = Number(doc.month || 0);
    if (roc && (roc < APP_CONFIG.START_ROC_YEAR || month < 1 || month > 12 || (roc === APP_CONFIG.START_ROC_YEAR && month < APP_CONFIG.START_MONTH))) {
      throw new Error('主 JSON 含有早於民國97年01月或無效年月的紀錄。');
    }
  });
  return true;
}

function mergeMasterData_(cloudData, incomingData) {
  validateMasterData_(incomingData);
  var base = cloudData ? cloneJson_(cloudData) : createEmptyMaster_();
  if (!Array.isArray(base.documents)) base.documents = [];
  var byId = indexDocumentsByFileId_(base.documents);
  (incomingData.documents || []).forEach(function(incoming) {
    var id = incoming.source.fileId;
    if (!byId[id]) {
      base.documents.push(cloneJson_(incoming));
      byId[id] = incoming;
      return;
    }
    var current = byId[id];
    var statusRank = function(doc) {
      if (!doc || doc.status === 'parse_failed' || !doc.fields) return 0;
      if (doc.status === 'parsed') return 2;
      return 1; // needs_review：有資料但必須人工核對
    };
    var currentRank = statusRank(current);
    var incomingRank = statusRank(incoming);
    var shouldReplace = incomingRank > currentRank ||
      (incomingRank === currentRank && (
        String(incoming.parsedAtTaipei || '') > String(current.parsedAtTaipei || '') ||
        Number(incoming.autoRetryCount || 0) > Number(current.autoRetryCount || 0)
      ));
    if (shouldReplace) {
      var replaceIndex = base.documents.findIndex(function(x) { return x.source && x.source.fileId === id; });
      if (replaceIndex >= 0) base.documents[replaceIndex] = cloneJson_(incoming);
      byId[id] = incoming;
    }
  });

  base.documents.sort(function(a, b) {
    if (a.yearAD !== b.yearAD) return a.yearAD - b.yearAD;
    if (a.month !== b.month) return a.month - b.month;
    return String(a.documentType).localeCompare(String(b.documentType));
  });
  base.appName = APP_CONFIG.APP_NAME;
  base.schemaVersion = APP_CONFIG.SCHEMA_VERSION;
  base.timezone = APP_CONFIG.TIMEZONE;
  base.startFrom = { yearRoc: APP_CONFIG.START_ROC_YEAR, month: APP_CONFIG.START_MONTH };
  base.createdAtTaipei = base.createdAtTaipei || incomingData.createdAtTaipei || nowTaipei_();
  base.lastPdfScanAtTaipei = incomingData.lastPdfScanAtTaipei || base.lastPdfScanAtTaipei || null;
  rebuildMasterSummaries_(base);
  return base;
}

function rebuildMasterSummaries_(master) {
  var groups = {};
  (master.documents || []).forEach(function(doc) {
    var key = String(doc.yearRoc) + '-' + pad2_(doc.month);
    if (!groups[key]) groups[key] = [];
    groups[key].push(doc);
  });
  var monthly = Object.keys(groups).sort().map(function(key) {
    var docs = groups[key].slice().sort(function(a, b) { return String(a.documentType).localeCompare(String(b.documentType)); });
    var valid = docs.filter(function(d) { return d.status !== 'parse_failed' && d.fields; });
    function sumPath(path) {
      if (!docs.length || valid.length !== docs.length) return null;
      var values = valid.map(function(doc) { return getNestedValue_(doc.fields, path); });
      if (!values.length || values.some(function(v) { return !isFiniteNumber_(v); })) return null;
      return values.reduce(function(a, b) { return a + b; }, 0);
    }
    var gross = sumPath('grossSubtotal');
    var deductions = sumPath('deductionSubtotal');
    var net = sumPath('netPay');
    var taxable = sumPath('taxableSubtotal');
    var fixed = sumPath('taxableFixed');
    var nonFixed = sumPath('taxableNonFixed');
    var untaxed = sumPath('untaxedIncome');
    var shiftComplete = valid.length === docs.length && valid.length > 0 && valid.every(function(d) { return d.fields.shiftIncome && d.fields.shiftIncome.complete && isFiniteNumber_(d.fields.shiftIncome.total); });
    var shift = shiftComplete ? valid.reduce(function(sum, d) { return sum + d.fields.shiftIncome.total; }, 0) : null;
    var roc = Number(key.split('-')[0]);
    var month = Number(key.split('-')[1]);
    return {
      yearRoc: roc,
      yearAD: roc + 1911,
      month: month,
      documentCount: docs.length,
      documentTypes: docs.map(function(d) { return d.documentType; }),
      status: valid.length !== docs.length ? 'parse_failed' : (docs.some(function(d) { return d.status !== 'parsed'; }) ? 'needs_review' : 'parsed'),
      grossSubtotal: gross,
      deductionSubtotal: deductions,
      netPay: net,
      taxableFixed: fixed,
      taxableNonFixed: nonFixed,
      taxableSubtotal: taxable,
      untaxedIncome: untaxed,
      shiftIncome: shift,
      nonShiftIncome: gross !== null && shift !== null ? gross - shift : null,
      documents: docs.map(function(d) {
        return {
          fileId: d.source.fileId,
          fileName: d.source.fileName,
          documentType: d.documentType,
          status: d.status,
          grossSubtotal: d.fields ? d.fields.grossSubtotal : null,
          deductionSubtotal: d.fields ? d.fields.deductionSubtotal : null,
          netPay: d.fields ? d.fields.netPay : null,
          taxableSubtotal: d.fields ? d.fields.taxableSubtotal : null,
          warnings: d.warnings || []
        };
      })
    };
  });

  var annualGroups = {};
  monthly.forEach(function(m) {
    if (!annualGroups[m.yearRoc]) annualGroups[m.yearRoc] = [];
    annualGroups[m.yearRoc].push(m);
  });
  var annual = Object.keys(annualGroups).map(function(rocString) {
    var rows = annualGroups[rocString];
    function sumMonth(path) {
      if (!rows.length) return null;
      var vals = rows.map(function(row) { return row[path]; });
      if (vals.some(function(v) { return !isFiniteNumber_(v); })) return null;
      return vals.reduce(function(a, b) { return a + b; }, 0);
    }
    return {
      yearRoc: Number(rocString),
      yearAD: Number(rocString) + 1911,
      monthCount: rows.length,
      grossSubtotal: sumMonth('grossSubtotal'),
      deductionSubtotal: sumMonth('deductionSubtotal'),
      netPay: sumMonth('netPay'),
      taxableFixed: sumMonth('taxableFixed'),
      taxableNonFixed: sumMonth('taxableNonFixed'),
      taxableSubtotal: sumMonth('taxableSubtotal'),
      untaxedIncome: sumMonth('untaxedIncome'),
      shiftIncome: sumMonth('shiftIncome')
    };
  }).sort(function(a, b) { return a.yearRoc - b.yearRoc; });

  master.monthlySummary = monthly;
  master.annualSummary = annual;
  master.statistics = {
    documentCount: master.documents.length,
    parsedCount: master.documents.filter(function(d) { return d.status === 'parsed'; }).length,
    needsReviewCount: master.documents.filter(function(d) { return d.status === 'needs_review'; }).length,
    failedCount: master.documents.filter(function(d) { return d.status === 'parse_failed'; }).length,
    monthlyRecordCount: monthly.length
  };
}

function saveMasterJsonUnlocked_(master) {
  var folder = DriveApp.getFolderById(APP_CONFIG.JSON_FOLDER_ID);
  var file = findMasterJsonFile_();
  var content = JSON.stringify(master);
  if (file) {
    file.setContent(content);
  } else {
    var blob = Utilities.newBlob(content, JSON_MIME, APP_CONFIG.MASTER_JSON_FILE_NAME);
    file = folder.createFile(blob);
  }
  var readBack = file.getBlob().getDataAsString('UTF-8');
  var verified;
  try { verified = JSON.parse(readBack); } catch (err) { throw new Error('雲端 JSON 寫入後無法重新讀取驗證。'); }
  if (readBack !== content || !verified || Number(verified.revision) !== Number(master.revision) || !Array.isArray(verified.documents) || verified.documents.length !== master.documents.length) {
    throw new Error('雲端 JSON 寫入後驗證不一致，請勿視為同步成功。');
  }
  return {
    fileId: file.getId(),
    fileName: file.getName(),
    sizeBytes: file.getSize(),
    modifiedAtTaipei: Utilities.formatDate(file.getLastUpdated(), APP_CONFIG.TIMEZONE, 'yyyy-MM-dd HH:mm:ss')
  };
}

function cloudBackup_(payload) {
  var incoming = payload.masterData || payload.data;
  validateMasterData_(incoming);
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) throw new Error('目前另一項備份作業正在執行，請稍後重試。');
  try {
    var cloud = readMasterJson_();
    var merged = mergeMasterData_(cloud, incoming);
    merged.revision = Number(cloud && cloud.revision || 0) + 1;
    merged.updatedAtTaipei = nowTaipei_();
    merged.lastCloudBackupAtTaipei = nowTaipei_();
    merged.lastBackupSource = String(payload.source || 'client');
    var fileInfo = saveMasterJsonUnlocked_(merged);
    var response = {
      saved: true,
      file: fileInfo,
      revision: merged.revision,
      documentCount: merged.documents.length,
      statistics: merged.statistics,
      backedUpAtTaipei: merged.lastCloudBackupAtTaipei,
      timezone: APP_CONFIG.TIMEZONE
    };
    if (payload.returnMasterData === true) response.masterData = merged;
    return response;
  } finally {
    lock.releaseLock();
  }
}

function getMaster_() {
  var master = readMasterJson_();
  if (!master) {
    return {
      found: false,
      masterData: createEmptyMaster_(),
      meta: getMasterMeta_(),
      retrievedAtTaipei: nowTaipei_()
    };
  }
  delete master._cloudFileId;
  delete master._cloudModifiedAtTaipei;
  return {
    found: true,
    masterData: master,
    meta: getMasterMeta_(),
    retrievedAtTaipei: nowTaipei_()
  };
}

function getMasterMeta_() {
  var file = findMasterJsonFile_();
  if (!file) {
    return {
      found: false,
      fileName: APP_CONFIG.MASTER_JSON_FILE_NAME,
      documentCount: 0,
      revision: 0,
      lastUpdatedAtTaipei: null,
      timezone: APP_CONFIG.TIMEZONE
    };
  }
  var data;
  try { data = JSON.parse(file.getBlob().getDataAsString('UTF-8')); }
  catch (err) { throw new Error('雲端主 JSON 損毀，停止同步以保護資料：' + err.message); }
  validateMasterData_(data);
  return {
    found: true,
    fileId: file.getId(),
    fileName: file.getName(),
    documentCount: data.documents.length,
    revision: Number(data.revision || 0),
    lastUpdatedAtTaipei: data.updatedAtTaipei || Utilities.formatDate(file.getLastUpdated(), APP_CONFIG.TIMEZONE, 'yyyy-MM-dd HH:mm:ss'),
    lastCloudBackupAtTaipei: data.lastCloudBackupAtTaipei || null,
    statistics: data.statistics || null,
    sizeBytes: file.getSize(),
    timezone: APP_CONFIG.TIMEZONE
  };
}

function listCloudBackups_() {
  var meta = getMasterMeta_();
  return {
    master: meta,
    backups: meta.found ? [{ fileName: meta.fileName, fileId: meta.fileId, revision: meta.revision, documentCount: meta.documentCount, modifiedAtTaipei: meta.lastUpdatedAtTaipei }] : [],
    checkedAtTaipei: nowTaipei_()
  };
}

function getPdfLink_(payload) {
  var fileId = String(payload.fileId || '').trim();
  if (!fileId) throw new Error('缺少 PDF fileId。');
  var file = Drive.Files.get(fileId, { fields: 'id,name,mimeType,webViewLink,modifiedTime', supportsAllDrives: true });
  if (!isPdfDriveFile_(file)) throw new Error('指定檔案不是 PDF（MIME 類型及副檔名皆不符合）。');
  return {
    fileId: file.id,
    fileName: file.name,
    webViewLink: file.webViewLink || ('https://drive.google.com/file/d/' + file.id + '/view'),
    modifiedAtTaipei: formatDriveTimeTaipei_(file.modifiedTime)
  };
}

// -----------------------------------------------------------------------------
// 統計共用及工具函式
// -----------------------------------------------------------------------------

function indexDocumentsByFileId_(documents) {
  var result = {};
  (documents || []).forEach(function(doc) {
    if (doc && doc.source && doc.source.fileId) result[doc.source.fileId] = doc;
  });
  return result;
}

function getNestedValue_(obj, path) {
  var parts = String(path).split('.');
  var current = obj;
  for (var i = 0; i < parts.length; i++) {
    if (current == null) return null;
    current = current[parts[i]];
  }
  return current;
}

function cloneJson_(value) {
  return JSON.parse(JSON.stringify(value));
}

function jsonOutput_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function apiError_(code, message) {
  return { ok: false, code: code, message: message, timestampTaipei: nowTaipei_() };
}

function toRocYear_(value) {
  var n = Number(value);
  if (!isFinite(n) || n <= 0) return null;
  if (n > 1911) n -= 1911;
  if (n < APP_CONFIG.START_ROC_YEAR || n > 300) return null;
  return Math.floor(n);
}

function nowTaipei_() {
  return Utilities.formatDate(new Date(), APP_CONFIG.TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
}

function taipeiDateParts_() {
  return {
    date: Utilities.formatDate(new Date(), APP_CONFIG.TIMEZONE, 'yyyy-MM-dd'),
    year: Number(Utilities.formatDate(new Date(), APP_CONFIG.TIMEZONE, 'yyyy')),
    month: Number(Utilities.formatDate(new Date(), APP_CONFIG.TIMEZONE, 'M')),
    day: Number(Utilities.formatDate(new Date(), APP_CONFIG.TIMEZONE, 'd'))
  };
}

function formatDriveTimeTaipei_(value) {
  if (!value) return '';
  var date = new Date(value);
  if (isNaN(date.getTime())) return '';
  return Utilities.formatDate(date, APP_CONFIG.TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
}

function normalizeDigits_(value) {
  return String(value || '').replace(/[０-９]/g, function(ch) {
    return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0);
  }).replace(/[，]/g, ',');
}

function extractNumbers_(value) {
  var matches = normalizeDigits_(value).match(/-?\d[\d,]*(?:\.\d+)?/g) || [];
  return matches.map(function(x) {
    var n = Number(x.replace(/,/g, ''));
    return isFinite(n) ? n : null;
  }).filter(function(x) { return x !== null; });
}

function parseMoney_(value) {
  var text = normalizeDigits_(value).trim();
  if (!text) return null;
  if (/^[—－–-]+$/.test(text)) return 0;
  var match = text.match(/^-?\s*([\d,]+)(?:\.\d+)?\s*(?:元)?$/);
  if (!match) return null;
  var number = Number(match[1].replace(/,/g, ''));
  return isFinite(number) ? number : null;
}

function isFiniteNumber_(value) {
  return typeof value === 'number' && isFinite(value);
}

function pad2_(value) {
  return ('0' + Number(value)).slice(-2);
}

function uniqueStrings_(items) {
  var seen = {};
  return (items || []).filter(function(item) {
    var key = String(item);
    if (seen[key]) return false;
    seen[key] = true;
    return true;
  });
}

/** 開發者可在 GAS 編輯器執行，檢查專案時區與台灣時間。 */
function testTaipeiTime() {
  Logger.log('Project timezone: %s', Session.getScriptTimeZone());
  Logger.log('Taipei now: %s', nowTaipei_());
  Logger.log('Taipei date parts: %s', JSON.stringify(taipeiDateParts_()));
  if (Session.getScriptTimeZone() !== APP_CONFIG.TIMEZONE) throw new Error('GAS 專案時區不是 Asia/Taipei。');
  return true;
}
