"use strict";

let reportRows = [];
let reportPage = 1;
let reportTotalCount = 0;
const REPORT_PAGE_SIZE = 1000;
const reportSystemNames = new Map();

function reportText(value) {
  return String(value ?? "");
}

function formatReportTime(value) {
  if (!value) return "-";

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "-";
  }

  return date.toLocaleString("zh-TW", {
    hour12: false
  });
}

function toIsoOrEmpty(value) {
  if (!value) return "";

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "";
  }

  return date.toISOString();
}

function buildReportParams({ includePage = true } = {}) {
  const params = new URLSearchParams();

  params.set("limit", String(REPORT_PAGE_SIZE));
  if (includePage) params.set("page", String(reportPage));

  const systemId =
    document.getElementById("reportSystem")?.value || "";

  const product =
    document.getElementById("reportProduct")?.value.trim() || "";

  const status =
    document.getElementById("reportStatus")?.value || "";

  const dateFrom =
    document.getElementById("reportDateFrom")?.value || "";

  const dateTo =
    document.getElementById("reportDateTo")?.value || "";

  if (systemId) {
    params.set("system_id", systemId);
  }

  if (product) {
    params.set("products", product);
  }

  if (status) {
    params.set("status", status);
  }

  const fromIso = toIsoOrEmpty(dateFrom);
  const toIso = toIsoOrEmpty(dateTo);

  if (fromIso) {
    params.set("date_from", fromIso);
  }

  if (toIso) {
    params.set("date_to", toIso);
  }

  const choice=document.getElementById("adminDataModeFilter");
  if(choice && choice.value) params.set("data_mode",choice.value);
  return params;
}


function filterRowsBySelectedDateRange(rows) {
  const fromValue = document.getElementById("reportDateFrom")?.value || "";
  const toValue = document.getElementById("reportDateTo")?.value || "";
  const from = fromValue ? new Date(fromValue) : null;
  const to = toValue ? new Date(toValue) : null;
  return rows.filter(row => {
    if (!row?.timestamp) return !from && !to;
    const t = new Date(row.timestamp);
    if (Number.isNaN(t.getTime())) return false;
    if (from && t < from) return false;
    if (to && t > to) return false;
    return true;
  });
}

function updateReportSummary(summary = {}) {
  const counts = summary && typeof summary === "object" ? summary : {};
  const total = Number(counts.total ?? reportTotalCount ?? reportRows.length) || 0;
  const ok = Number(counts.okCount ?? reportRows.filter(row => row.status === "OK").length) || 0;
  const ng = Number(counts.ngCount ?? reportRows.filter(row => row.status === "NG").length) || 0;
  const pending = Number(counts.pendingCount ?? reportRows.filter(row => row.status === "PENDING").length) || 0;
  const unmatched = Number(counts.unmatchedCount ?? reportRows.filter(row => row.status === "UNMATCHED_DEFECT").length) || 0;
  const classified = Number(counts.classifiedTotal ?? (ok + ng)) || 0;
  const other = Math.max(0, total - ok - ng - pending - unmatched);
  const yieldRate = classified > 0 ? `${((ok / classified) * 100).toFixed(1)}%` : "不適用";

  const values = {
    reportTotal: total,
    reportClassified: classified,
    reportOk: ok,
    reportNg: ng,
    reportPending: pending,
    reportUnmatched: unmatched,
    reportOther: other,
    reportYield: yieldRate
  };
  for (const [id, value] of Object.entries(values)) {
    const element = document.getElementById(id);
    if (element) element.textContent = String(value);
  }
}

function updateReportPagination() {
  const pages = Math.max(1, Math.ceil(reportTotalCount / REPORT_PAGE_SIZE));
  const previous = document.getElementById("reportPrevPageBtn");
  const next = document.getElementById("reportNextPageBtn");
  const pageLabel = document.getElementById("reportPageLabel");
  if (previous) previous.disabled = reportPage <= 1;
  if (next) next.disabled = reportPage >= pages;
  if (pageLabel) pageLabel.textContent = `第 ${reportPage} / ${pages} 頁`;
}

function renderReportRows() {
  const body = document.getElementById("reportTableBody");

  if (!body) return;

  body.replaceChildren();

  if (!reportRows.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");

    cell.colSpan = 8;
    cell.className = "reportEmpty";
    cell.textContent = "目前沒有符合條件的資料";

    row.appendChild(cell);
    body.appendChild(row);

    return;
  }

  reportRows.forEach(item => {
    const row = document.createElement("tr");

    const timeCell = document.createElement("td");
    timeCell.textContent = formatReportTime(item.timestamp);

    const systemCell = document.createElement("td");
    const systemId = reportText(item.system_id);
    systemCell.textContent = reportSystemNames.get(systemId) || systemId || "-";
    if (systemId) systemCell.title = `system_id：${systemId}`;

    const idCell = document.createElement("td");
    idCell.textContent =
      reportText(item.id) || "-";

    const productCell = document.createElement("td");
    productCell.textContent =
      reportText(item.product) || "未分類";

    const statusCell = document.createElement("td");
    statusCell.textContent =
      reportText(item.status) || "-";

    if (item.status === "OK") {
      statusCell.className = "reportStatusOk";
    }

    if (item.status === "NG") {
      statusCell.className = "reportStatusNg";
    }

    const sourceStatusCell = document.createElement("td");
    sourceStatusCell.textContent = reportText(item.source_status || item.status) || "-";

    const statusMappingCell = document.createElement("td");
    statusMappingCell.textContent = item.status_mapping === "GOOD_TO_OK" ? "GOOD → OK" : (item.status_mapping ? "未轉換" : "舊資料");

    const imageCell = document.createElement("td");

    if (item.image_url) {
      const link = document.createElement("a");

      link.className = "reportImageLink";
      link.href = item.image_url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "查看圖片";

      imageCell.appendChild(link);
    } else {
      imageCell.textContent = "-";
    }

    row.append(
      timeCell,
      systemCell,
      idCell,
      productCell,
      statusCell,
      sourceStatusCell,
      statusMappingCell,
      imageCell
    );

    body.appendChild(row);
  });
}

async function loadReportSystems() {
  const select = document.getElementById("reportSystem");

  if (!select) return;

  try {
    const response = await fetch("/api/systems?limit=1000", {
      credentials: "same-origin",
      cache: "no-store"
    });

    if (response.status === 401) {
      window.location.href = "login.html";
      return;
    }

    if (!response.ok) {
      return;
    }

    const systems = await response.json();

    if (!Array.isArray(systems)) return;

    systems.forEach(system => {
      const option = document.createElement("option");

      option.value =
        reportText(system.system_id);

      const systemName = reportText(system.name) || "未命名機台";
      option.textContent = systemName;
      option.title = `system_id：${reportText(system.system_id)}`;
      reportSystemNames.set(reportText(system.system_id), systemName);

      select.appendChild(option);
    });
  } catch (error) {
    console.error("機台清單讀取失敗", error);
  }
}

async function loadReport() {
  const message = document.getElementById("reportResultMessage");
  if (message) message.textContent = "正在查詢資料...";

  try {
    const params = buildReportParams();
    const summaryParams = buildReportParams({ includePage: false });
    const [rowsResponse, summaryResponse] = await Promise.all([
      fetch(`/api/defects?${params.toString()}`, {
        credentials: "same-origin", cache: "no-store"
      }),
      fetch(`/api/summary?${summaryParams.toString()}`, {
        credentials: "same-origin", cache: "no-store"
      })
    ]);

    if (rowsResponse.status === 401 || summaryResponse.status === 401) {
      window.location.href = "login.html";
      return;
    }
    const rowsData = await rowsResponse.json();
    const summaryData = await summaryResponse.json();
    if (!rowsResponse.ok) throw new Error(rowsData?.message || "報表明細查詢失敗");
    if (!summaryResponse.ok) throw new Error(summaryData?.message || "報表統計查詢失敗");

    reportRows = Array.isArray(rowsData) ? rowsData : [];
    reportTotalCount = Number(rowsResponse.headers.get("X-Total-Count")) || reportRows.length;
    updateReportSummary(summaryData);
    renderReportRows();
    updateReportPagination();

    const first = reportTotalCount ? ((reportPage - 1) * REPORT_PAGE_SIZE + 1) : 0;
    const last = Math.min(reportPage * REPORT_PAGE_SIZE, reportTotalCount);
    if (message) {
      message.textContent = `顯示第 ${first}–${last} 筆，共 ${reportTotalCount} 筆；統計依全部符合條件資料計算。`;
    }
  } catch (error) {
    reportRows = [];
    reportTotalCount = 0;
    updateReportSummary({ total: 0, okCount: 0, ngCount: 0, pendingCount: 0, unmatchedCount: 0, classifiedTotal: 0 });
    renderReportRows();
    updateReportPagination();
    if (message) message.textContent = error.message || "報表資料查詢失敗";
  }
}

async function exportReportCsv() {
  try {
    const params = buildReportParams();

    params.set("limit", "10000");

    const response = await fetch(
      `/api/defects/export.csv?${params.toString()}`,
      {
        credentials: "same-origin",
        cache: "no-store",
        headers: {
          Accept: "text/csv"
        }
      }
    );

    if (response.status === 401) {
      window.location.href = "login.html";
      return;
    }

    if (!response.ok) {
      throw new Error("CSV 匯出失敗");
    }

    const blob = await response.blob();

    const url = URL.createObjectURL(blob);

    const link = document.createElement("a");

    link.href = url;

    link.download =
      `瑕疵事件紀錄-${new Date()
        .toISOString()
        .slice(0, 10)}.csv`;

    document.body.appendChild(link);

    link.click();
    link.remove();

    URL.revokeObjectURL(url);
  } catch (error) {
    alert(
      error.message || "CSV 匯出失敗，請稍後再試"
    );
  }
}

function resetReportFilters() {
  reportPage = 1;
  document.getElementById("reportDateFrom").value = "";
  document.getElementById("reportDateTo").value = "";
  document.getElementById("reportSystem").value = "";
  document.getElementById("reportProduct").value = "";
  document.getElementById("reportStatus").value = "";

  loadReport();
}

function printReport() {
  if (!reportRows.length) {
    alert("目前沒有可列印的報表資料");
    return;
  }

  window.print();
}

document.addEventListener("DOMContentLoaded", async () => {
  document
    .getElementById("reportSearchBtn")
    ?.addEventListener("click", () => { reportPage = 1; loadReport(); });

  document.getElementById("reportPrevPageBtn")?.addEventListener("click", () => {
    if (reportPage > 1) { reportPage -= 1; loadReport(); }
  });
  document.getElementById("reportNextPageBtn")?.addEventListener("click", () => {
    if (reportPage < Math.ceil(reportTotalCount / REPORT_PAGE_SIZE)) { reportPage += 1; loadReport(); }
  });

  document
    .getElementById("reportResetBtn")
    ?.addEventListener("click", resetReportFilters);

  document
    .getElementById("reportCsvBtn")
    ?.addEventListener("click", exportReportCsv);

  document
    .getElementById("reportPdfBtn")
    ?.addEventListener("click", printReport);

  await loadReportSystems();

  await loadReport();
});

// Display-only admin control; server still enforces access on every request.
(() => {
 const role=sessionStorage.getItem("role");
 if(role!=="super_admin")return;
 const container=document.createElement("div");container.style.cssText="margin:12px 0;padding:10px;border:1px solid #385171;border-radius:9px";
 const label=document.createElement("label");label.textContent="管理員資料檢視： ";label.htmlFor="adminDataModeFilter";
 const select=document.createElement("select");select.id="adminDataModeFilter";
 for(const [v,n] of [["PRODUCTION","正式資料"],["TEST","測試資料"],["ALL","全部資料（管理員）"]]){const o=document.createElement("option");o.value=v;o.textContent=n;select.appendChild(o);}
 container.append(label,select);
 const target=document.querySelector("main")||document.querySelector(".main-content")||document.body;
 target.insertBefore(container,target.firstChild);
 select.addEventListener("change",()=>{if(typeof loadReport==='function')loadReport();else window.location.reload();});
})();
