import { reportCopy, reportLanguage } from "./report-language.mjs";
import { githubRepositoryLink, materialLinks, MAX_MATERIAL_LINKS, referencedRepositories } from "./material-links.js";
import { resolutionLabel, responseNote, deliberationSections, conclusionRows, scopeLabels, researchEndLabel } from "./review-results.js";

const form = document.querySelector("#sign-in");
const error = document.querySelector("#error");
const labels = { openai: "OpenAI", claude: "Claude" };
const koreanReport = reportCopy("ko");
function reviewerName(roles, side, copy = koreanReport) {
  if (!roles) return labels[side];
  return side === "openai" ? copy.t("검토자 1") + " · " + roles.reviewer1.model : copy.t("검토자 2") + " · " + roles.reviewer2.model;
}
const budgetLabels = { openai: "OpenAI", claude: "Anthropic" };
const budgetForm = document.querySelector("#budget-form");
const budgetSection = document.querySelector("#api-budgets");
const budgetSettings = document.querySelector("#budget-settings");
const budgetMessage = document.querySelector("#budget-message");
const resetBudget = document.querySelector("#reset-budget");
const resetConfirm = document.querySelector("#reset-confirm");
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });
const errorLabels = { api_budget_exhausted: "설정한 예산 한도에서 이 단계의 비용을 확보할 수 없습니다.",
  output_limit: "모델 답변이 출력 한도에 도달해 완료되지 않았습니다.",
  provider_credits_exhausted: "Anthropic API 크레딧이 부족합니다. Claude Console의 Billing에서 잔액을 확인하세요.",
  formatter_budget_exhausted: "선택한 모델에서 안건 정리 비용을 확보할 수 없습니다. 예산을 확인하거나 다른 정리 모델을 선택하세요.",
  api_pricing_required: "선택한 모델의 요율을 먼저 설정하세요.", budget_in_use: "진행 중인 요청에 이미 배정한 금액이 있습니다.",
  invalid_budget: "0에서 100,000 사이의 USD 금액을 입력하세요.",
  brief_format_failed: "안건 정리를 완료할 수 없습니다. 다시 시도하거나 정해진 형식으로 직접 입력하세요.",
  version_conflict: "진행 상태가 바뀌었습니다. 갱신된 화면에서 다시 시도하세요.",
  public_question_required: "웹 조사에 보낼 질문을 입력하거나 공통 자료로 검토를 시작하세요.",
  web_agenda_not_allowed: "이 안건에서는 별도 공개 질문을 보내거나 공통 자료로 검토를 시작하세요.",
  research_unavailable: "이 검토에서는 독립 웹 조사를 사용할 수 없습니다.",
  model_unavailable: "선택한 모델을 사용할 수 없습니다. 검토 옵션에서 모델을 다시 선택하세요.",
  invalid_credentials: "저장할 API 키를 확인하세요.",
  credential_storage_failed: "Windows의 사용자별 키 저장소를 열거나 갱신할 수 없습니다.",
  model_keys_in_use: "진행 중인 정리나 검토가 끝난 뒤 키를 변경하세요.",
  execution_mode_in_use: "실제 API에서 진행 중인 안건 정리나 검토가 끝나거나 중단된 뒤 모의 실행으로 바꿀 수 있습니다.",
  execution_mode_changed: "실행 모드가 바뀌었습니다. 현재 모드에서 안건을 다시 준비하세요.",
  model_keys_required: "설정에서 OpenAI와 Anthropic API 키를 저장하세요.",
  model_credentials_rejected: "공급자가 정리 모델 요청을 거부했습니다. 설정에서 API 키와 모델 사용 권한을 확인하세요.",
  invalid_repository_credentials: "GitHub 저장소 주소와 github_pat_로 시작하는 토큰을 확인하세요.",
  repository_access_failed: "저장소를 읽을 수 없습니다. 토큰의 만료일, 저장소 선택, Contents 읽기 권한, 조직 승인을 확인하세요.",
  repository_not_connected: "설정에서 이 GitHub 저장소를 다시 연결하세요.",
  repository_connection_limit: "저장소는 최대 20개까지 연결할 수 있습니다.",
  repository_scope_limit: "저장소 파일 목록이 너무 큽니다. 필요한 코드나 문서 발췌를 안건이나 공통 자료에 붙여넣어 진행할 수 있습니다.",
  repository_review_expired: "저장소 자료 선택이 만료되었습니다. 안건 확인을 다시 준비하세요.",
  formatting_expired: "안건 정리 결과가 만료되었습니다. 안건 확인을 다시 준비하세요.",
  invalid_ledger_credentials: "Ledger 저장소 주소와 github_pat_로 시작하는 토큰을 확인하세요.",
  ledger_access_failed: "Ledger 저장소나 이슈를 읽을 수 없습니다. 토큰의 만료일, 저장소 선택, Issues 권한, 조직 승인을 확인하세요.",
  ledger_issues_disabled: "이 저장소는 Issues가 꺼져 있어 Ledger로 쓸 수 없습니다.",
  ledger_not_connected: "연결된 Ledger 저장소가 없습니다.",
  ledger_private_required: "‘원문과 보고서 포함’ 기록은 비공개로 확인된 Ledger 저장소에만 쓸 수 있습니다. 저장소를 비공개로 바꿨다면 설정에서 다시 연결하세요.",
  ledger_unavailable: "Ledger 연결이 바뀌었거나 사용할 수 없습니다. 설정의 GitHub 기록(Ledger)을 확인한 뒤 다시 준비하세요." };
const errorText = (err) => errorLabels[err.message] ?? err.message;
const phases = { research: "독립 조사", initial: "독립 초안", cross_review: "양방향 교차 검토", narrating: "보고서 작성",
  confirming: "양측 최종 확인", checking_conditions: "남은 조건 확인", waiting_for_owner: "사용자 확인 대기", finished: "검토 종료", cancelled: "검토 중단" };
const outcomes = { "owner no response": "오너 응답 없이 종료", pending: "확인 대기 (pending)", agreement: "합의", "conditional agreement": "조건부 합의", "conditions pending": "조건 확인 대기 (pending)",
  "disagreement documented": "의견 차이 기록", "execution incomplete": "검토 미완료" };
const budgetErrors = ["api_budget_exhausted", "formatter_budget_exhausted"];

function appendText(parent, tag, value) {
  const element = document.createElement(tag);
  element.textContent = value;
  parent.append(element);
  return element;
}

function focusReviewHeading(selector) {
  const heading = document.querySelector(selector);
  const narrowScreen = window.matchMedia("(max-width: 600px)").matches;
  heading.focus({ preventScroll: narrowScreen });
  if (narrowScreen) heading.closest("section").scrollIntoView({ block: "start" });
}

function showClaims(tableBody, cards, rows) {
  const columns = tableBody.closest("table").tHead.rows[0].cells;
  tableBody.replaceChildren();
  cards.replaceChildren();
  for (const values of rows) {
    const row = document.createElement("tr");
    const card = document.createElement("li");
    const fields = document.createElement("dl");
    values.forEach((value, index) => {
      appendText(row, "td", value);
      const field = document.createElement("div");
      appendText(field, "dt", columns[index].textContent);
      appendText(field, "dd", value || "—");
      fields.append(field);
    });
    tableBody.append(row);
    card.append(fields);
    cards.append(card);
  }
}

function evidenceLocation(row, copy = koreanReport) {
  const name = row.title ?? row.path ?? row.url ?? copy.t("제출 자료");
  if (row.start_line) return name + " · " + copy.lines(row.start_line, row.end_line);
  return row.section_heading ? name + " · " + copy.section(row.section_heading) : name;
}

function showEvidence(list, row, copy = koreanReport) {
  const item = document.createElement("li");
  item.id = "evidence-" + row.id;
  item.textContent = row.id + " · " + copy.status(row.grade) + " · ";
  const label = evidenceLocation(row, copy);
  if (row.grade === "app_verified" && row.provenance === "public_research" && /^https:\/\//i.test(row.url)) {
    const link = document.createElement("a");
    link.href = row.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = label;
    item.append(link);
  } else item.append(label);
  if (row.after_last_round) item.append(" · " + copy.t("마지막 라운드 뒤 확보 · 양쪽 검토 전"));
  if (row.focused) item.append(" · " + copy.t("안건 관련 구간"));
  if (row.partial || row.truncated) item.append(" · " + copy.t("일부 발췌"));
  if (row.matched_phrases?.length) item.append(" · " + row.matched_phrases.join(" / "));
  list.append(item);
}

function showBudget(balances, fill = false) {
  const status = document.querySelector("#budget-status");
  status.replaceChildren();
  for (const input of budgetForm.querySelectorAll("input:not(:disabled)")) {
    const account = balances[input.name];
    if (fill) input.value = account.limit_usd ?? "";
    const row = document.createElement("li");
    const line = document.createElement("div");
    line.className = "budget-line";
    appendText(line, "strong", budgetLabels[input.name]);
    const amount = document.createElement("span");
    amount.className = account.limit_usd === null ? "hint" : "budget-remaining";
    amount.textContent = account.limit_usd === null ? "한도 없음" : "남은 " + usd.format(account.remaining_usd);
    line.append(amount);
    row.append(line);
    const details = ["사용 추정 " + usd.format(account.used_usd)];
    if (account.limit_usd !== null) details.unshift("한도 " + usd.format(account.limit_usd));
    if (account.uncertain_usd) details.push("사용량 미확인 " + usd.format(account.uncertain_usd));
    if (account.reserved_usd) details.push("진행 중 배정 " + usd.format(account.reserved_usd));
    appendText(row, "p", details.join(" · "));
    row.lastElementChild.className = "hint";
    status.append(row);
  }
}

async function refreshBudget(fill = false) {
  if (!budgetSection.hidden) showBudget(await api("/api/budget"), fill);
}

budgetForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const limits = Object.fromEntries([...new FormData(budgetForm)].map(([key, value]) => [key, value === "" ? null : Number(value)]));
  try {
    showBudget(await api("/api/budget", limits), true);
    budgetMessage.textContent = "예산 한도를 저장했습니다.";
    runError.textContent = "";
    invalidateDraft();
  } catch (err) { budgetMessage.textContent = errorText(err); }
});

function showResetConfirmation(open) {
  resetConfirm.hidden = !open;
  resetBudget.setAttribute("aria-expanded", String(open));
  (open ? document.querySelector("#confirm-reset") : resetBudget).focus();
}

resetBudget.addEventListener("click", () => showResetConfirmation(true));
document.querySelector("#cancel-reset").addEventListener("click", () => showResetConfirmation(false));
document.querySelector("#confirm-reset").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    showBudget(await api("/api/budget/reset", {}));
    showResetConfirmation(false);
    budgetMessage.textContent = "API 사용액을 초기화했습니다. 설정한 예산 한도는 그대로 적용됩니다.";
    invalidateDraft();
  } catch (err) { budgetMessage.textContent = errorText(err); }
  finally { button.disabled = false; }
});

async function loadWorkspace() {
  const response = await fetch("/api/config");
  if (response.status === 401) return;
  if (!response.ok) throw new Error("Could not load settings");
  const [config, settings] = await Promise.all([response.json(), api("/api/settings")]);
  applySettings(settings);
  await applyConfig(config);
  form.hidden = true;
  document.querySelector("#workspace").hidden = false;
  document.querySelector("#open-settings").hidden = false;
  document.querySelector("#open-help").hidden = false;
  const saved = savedRunId();
  if (saved && !viewedRunId) void openRun(saved, location.hash !== "#sample");
  if (location.hash === "#sample") void showHelp();
}

async function loadHelp() {
  const { body, guide } = await api("/api/sample");
  document.querySelector("#guide-title").textContent = "예제로 따라 하기 · " + guide.title;
  document.querySelector("#guide-narrative").textContent = guide.narrative;
  document.querySelector("#guide-check").textContent = guide.check;
  const direct = document.querySelector("#guide-direct");
  direct.replaceChildren();
  for (const [label, value] of [["제목", guide.title], ["결정할 질문", guide.question], ["판단 기준", guide.criteria],
    ["선택지", guide.options.join("\n")], ["공통 자료", guide.materials]]) {
    appendText(direct, "dt", label);
    appendText(direct, "dd", value);
  }
  document.querySelector("#summary").textContent = body.narrative;
  document.querySelector("#outcome").textContent = outcomes[body.outcome] ?? body.outcome;
  showPlans(document.querySelector("#sample-plan"), body.implementation_plans, (id) => body.options.find((item) => item.id === id)?.label ?? id);
  showClaims(document.querySelector("#claims"), document.querySelector("#sample-claim-cards"),
    body.claims.map((claim) => [labels[claim.raised_by], claim.claim, claim.evidence]));
  const confirmations = document.querySelector("#confirmations");
  confirmations.replaceChildren();
  for (const item of body.confirmations) {
    appendText(confirmations, "dt", labels[item.participant]);
    appendText(confirmations, "dd", outcomes[item.stance] ?? item.stance);
  }
  document.querySelector("#help-guide").hidden = false;
}

let helpLoad;
async function showHelp() {
  const dialog = document.querySelector("#help");
  const status = document.querySelector("#help-status");
  if (!dialog.open) dialog.showModal();
  if (!helpLoad) {
    status.textContent = "예제를 불러오는 중입니다.";
    helpLoad = loadHelp().then(() => { status.textContent = ""; }, () => {
      status.textContent = "예제를 불러오지 못했습니다. 도움말을 다시 열어 보세요.";
      helpLoad = undefined;
    });
  }
  await helpLoad;
}

document.querySelector("#auto-save").onchange = async (event) => {
  const box = event.target;
  try { await api("/api/settings/storage", { enabled: box.checked }); }
  catch (error) { box.checked = !box.checked; settingsError.textContent = errorText(error); }
};
async function applyConfig(config) {
  document.querySelector("#auto-save").checked = config.runStorage.enabled;
  document.querySelector("#save-path").textContent = config.runStorage.path;
  const nextMode = config.demo ? "demo" : "live";
  if (currentMode !== nextMode) {
    cachedRepositoryReview = undefined;
    excludedRepositoryFiles = new Set();
    invalidateDraft();
  }
  currentMode = nextMode;
  modeSelector.hidden = false;
  for (const button of modeOptions) button.setAttribute("aria-pressed", String(button.dataset.mode === currentMode));
  document.querySelector("#research-fields").hidden = researchOption.disabled = !config.web;
  budgetSection.hidden = !config.budget;
  document.querySelector("#budget-setup-note").hidden = config.budget;
  document.querySelector("#budget-setup-note").textContent = config.modelKeysReady
    ? "실제 API 모드에서 예산 한도를 설정할 수 있습니다."
    : "OpenAI와 Anthropic 키를 연결하고 실제 API 모드를 선택하면 예산을 설정할 수 있습니다.";
  apiReady = config.budget;
  queueEstimate();
  const auxiliaryModel = config.modelCatalog.openai.find((model) => model !== config.modelDefaults.openai);
  for (const [role, select] of Object.entries(roleSelects)) {
    const previous = select.value;
    const defaultProvider = role === "reviewer2" ? "claude" : "openai";
    const defaultModel = (["formatter", "narrator"].includes(role) && auxiliaryModel) || config.modelDefaults[defaultProvider];
    select.replaceChildren();
    for (const [provider, models] of Object.entries(config.modelCatalog)) {
      const group = document.createElement("optgroup");
      group.label = labels[provider];
      for (const model of models) {
        const isDefault = provider === defaultProvider && model === defaultModel;
        group.append(new Option(model, JSON.stringify({ provider, model }), isDefault, isDefault));
      }
      select.append(group);
    }
    if ([...select.options].some((option) => option.value === previous)) select.value = previous;
  }
  showSameModelNote();
  document.querySelector("#ledger-fields").hidden = ledgerEnabled.disabled = !config.ledger;
  if (!config.ledger) ledgerEnabled.checked = false;
  ledgerRepo.value = config.ledgerRepo ?? "";
  const privateLedger = config.ledgerVisibility === "private";
  ledgerFullOption.disabled = !privateLedger;
  if (!privateLedger && councilForm.elements.ledgerMode.value === "full") councilForm.elements.ledgerMode.value = "metadata_only";
  document.querySelector("#ledger-public-warning").hidden = !config.ledger || privateLedger;
  updateRepositoryChoice();
  await refreshBudget(true);
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = form.querySelector("button");
  button.disabled = true;
  error.textContent = "";
  try {
    const response = await fetch("/api/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: new FormData(form).get("code").trim() })
    });
    form.reset();
    if (!response.ok) {
      error.textContent = "코드를 확인하세요. 이미 사용한 코드라면 앱을 다시 실행해 새 코드를 받으세요.";
      return;
    }
    await loadWorkspace();
  } catch {
    error.textContent = "로컬 앱에 연결할 수 없습니다. 터미널에서 실행 상태를 확인하세요.";
  } finally {
    button.disabled = false;
  }
});

const runError = document.querySelector("#run-error");
const preview = document.querySelector("#preview");
const webApprovalForm = document.querySelector("#web-approval");
const webQuestion = webApprovalForm.elements.question;
const webAgendaDetails = document.querySelector("#web-share-details");
const startButton = document.querySelector("#start");
const startWebButton = document.querySelector("#start-web");
const progress = document.querySelector("#progress");
const progressError = document.querySelector("#progress-error");
const runDetails = document.querySelector("#run-details");
const runReadStatus = document.querySelector("#run-read-status");
const retryRunStatus = document.querySelector("#retry-run-status");
const currentRunKey = "decision-council.current-run";
const runReadBackoff = [1000, 2500, 5000];
let preparation;
let assessmentPayload;
let ledgerRequestId;
let pollTimer;
let pollVersion = 0;
let pollFailures = 0;
let draftVersion = 0;
let lastBudgetRefresh = 0;
let viewedRunId;
let renderedVersion;

async function api(path, data) {
  const response = await fetch(path, data === undefined ? {} : {
    method: "POST", headers: { "content-type": "application/json", "x-council-mode": currentMode }, body: JSON.stringify(data)
  });
  const result = await response.json();
  if (result.error === "execution_mode_changed") {
    const config = await api("/api/config").catch(() => null);
    if (config) await applyConfig(config).catch(() => {});
    runError.textContent = errorLabels.execution_mode_changed;
  }
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result;
}

function savedRunId() {
  try {
    const id = sessionStorage.getItem(currentRunKey);
    return /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(id ?? "") ? id : null;
  } catch { return null; }
}

function rememberRun(id) {
  try {
    if (id) sessionStorage.setItem(currentRunKey, id);
    else sessionStorage.removeItem(currentRunKey);
  } catch { /* A blocked storage setting only prevents refresh recovery. */ }
}

const councilForm = document.querySelector("#council-form");
const narrative = document.querySelector("#narrative");
const structuredFields = document.querySelector("#structured-fields");
const inputMode = document.querySelector("#input-mode");
const prepareButton = document.querySelector("#prepare");
const formatter = document.querySelector("#formatter");
const prepareStatus = document.querySelector("#prepare-status");
const settingsDialog = document.querySelector("#settings");
const reviewOptions = document.querySelector("#review-options");
const researchOption = councilForm.elements.research;
const roleSelects = { formatter, narrator: councilForm.elements.narrator,
  reviewer1: councilForm.elements.reviewer1, reviewer2: councilForm.elements.reviewer2 };
function showSameModelNote() {
  const first = roleSelects.reviewer1.value;
  document.querySelector("#same-model-note").hidden = !first || first !== roleSelects.reviewer2.value;
}
const domainLists = [councilForm.elements.allowed_domains, councilForm.elements.blocked_domains];
const ledgerEnabled = councilForm.elements.ledgerEnabled;
const ledgerRepo = councilForm.elements.ledgerRepo;
const ledgerOptions = document.querySelector("#ledger-options");
const ledgerFullOption = councilForm.elements.ledgerMode.querySelector('option[value="full"]');
const ledgerForm = document.querySelector("#ledger-form");
const ledgerStatus = document.querySelector("#ledger-settings-status");
const ledgerError = document.querySelector("#ledger-settings-error");
const visibilityLabels = { private: "비공개", public: "공개", internal: "내부(조직)" };
const modeSelector = document.querySelector("#execution-mode");
const modeOptions = modeSelector.querySelectorAll("button[data-mode]");
const modeFeedback = document.querySelector("#mode-feedback");
const modeStatus = document.querySelector("#mode-status");
const modelSettings = document.querySelector("#model-settings");
const repositorySettings = document.querySelector("#repository-settings");
const settingsError = document.querySelector("#settings-error");
const settingsStatus = document.querySelector("#settings-status");
const repositorySelect = document.querySelector("#agenda-repository");
let connectedRepositories = [];
let cachedRepositoryReview;
let excludedRepositoryFiles = new Set();
let apiReady = false;
let currentMode = "demo";
let modelKeyStatus = {};

function directBrief(form) {
  return { title: form.get("title"), question: form.get("question"), criteria: form.get("criteria"),
    ...Object.fromEntries(Object.keys(scopeLabels).map((key) => [key, form.get(key) ?? ""])),
    materials: form.get("materials"), options: form.get("options").split(/\r?\n/).map((value) => value.trim()).filter(Boolean) };
}

function repositoryContext({ title, question, criteria, materials, options, ...scope }) {
  return [title, question, criteria, ...Object.values(scope), options.join("\n"), materials].join("\n\n").slice(0, 30_000);
}

function repositoryForAgenda() {
  if (currentMode === "demo") return null;
  if (repositorySelect.value === "none") return null;
  if (repositorySelect.value && repositorySelect.value !== "auto") return repositorySelect.value;
  const text = structuredFields.hidden ? narrative.value : councilForm.elements.materials.value;
  return referencedRepositories(text, connectedRepositories)[0] ?? null;
}

function updateRepositoryChoice() {
  const name = repositoryForAgenda();
  const hint = document.querySelector("#repository-choice-help");
  document.querySelector("#repository-choice").hidden = currentMode === "demo" || !connectedRepositories.length;
  if (!name) {
    hint.textContent = "연결한 저장소 주소를 " + (structuredFields.hidden ? "안건에" : "공통 자료에") + " 붙여넣으면 자동으로 선택됩니다.";
  } else {
    hint.textContent = name + "의 후보 경로와 발췌문을 정리 모델에 보내 필요한 근거를 확인합니다. 두 모델이 검토에 사용할 자료는 다음 화면에서 고를 수 있습니다.";
  }
  updateReviewOptions(name);
}

function applySettings(settings) {
  modelKeyStatus = settings.models;
  document.querySelector("#settings-storage").textContent = {
    windows: "이 Windows 계정으로 보호되는 로컬 저장소에 키를 저장합니다.",
    session: "이 환경에서는 앱을 실행하는 동안 연결을 유지합니다.",
    unavailable: "키 저장소를 열 수 없습니다."
  }[settings.storage];
  for (const side of ["openai", "claude"]) {
    document.querySelector("#" + side + "-key-status").textContent = {
      saved: "키 저장됨", environment: "실행 환경의 키 사용 중", null: "키 필요"
    }[settings.models[side]];
    document.querySelector('[data-clear-model="' + side + '"]').hidden = settings.models[side] !== "saved";
  }
  connectedRepositories = settings.repositories.map(({ name }) => name);
  const list = document.querySelector("#connected-repositories");
  list.replaceChildren();
  for (const { name, branch } of settings.repositories) {
    const row = document.createElement("li");
    appendText(row, "span", name + " · " + branch);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "text-button";
    button.textContent = "연결 해제";
    button.setAttribute("aria-label", name + " 연결 해제");
    button.addEventListener("click", () => void saveSettings("/api/settings/repositories", { name, remove: true }, "저장소 연결을 해제했습니다.", button));
    row.append(button);
    list.append(row);
  }
  const previous = repositorySelect.value;
  repositorySelect.replaceChildren(new Option("안건의 저장소 주소에서 찾기", "auto"), new Option("저장소 자료 사용 안 함", "none"),
    ...connectedRepositories.map((name) => new Option(name, name)));
  if (previous === "none" || connectedRepositories.includes(previous)) repositorySelect.value = previous;
  if (cachedRepositoryReview && !connectedRepositories.includes(cachedRepositoryReview.name)) cachedRepositoryReview = undefined;
  const ledgerList = document.querySelector("#ledger-connection");
  ledgerList.replaceChildren();
  if (settings.ledger) {
    const { name, visibility } = settings.ledger;
    const row = document.createElement("li");
    appendText(row, "span", name + " · " + (visibilityLabels[visibility] ?? visibility) + " · 토큰 저장됨");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "text-button";
    button.textContent = "연결 삭제";
    button.setAttribute("aria-label", name + " Ledger 연결 삭제");
    button.addEventListener("click", () => void saveSettings("/api/settings/ledger", { remove: true }, "Ledger 연결과 저장한 토큰을 삭제했습니다.", button, ledgerMessages));
    row.append(button);
    ledgerList.append(row);
  }
  document.querySelector("#ledger-form-title").textContent = settings.ledger ? "다른 저장소나 새 토큰으로 교체" : "Ledger 저장소 연결";
  document.querySelector("#save-ledger").textContent = settings.ledger ? "Ledger 교체" : "Ledger 연결";
  updateRepositoryChoice();
  updateMaterialLinks();
}

const ledgerMessages = { status: ledgerStatus, error: ledgerError };
async function saveSettings(path, input, status, button, messages = { status: settingsStatus, error: settingsError }) {
  const { status: statusLine, error: errorLine } = messages;
  errorLine.textContent = "";
  statusLine.textContent = "";
  button.disabled = true;
  try {
    applySettings(await api(path, input));
    invalidateDraft();
    const config = await api("/api/config");
    await applyConfig(config);
    if (path === "/api/settings/models" && config.demo && config.modelKeysReady) {
      modeStatus.textContent = "두 키가 연결되었습니다. 설정을 닫고 상단의 실제 API 실행을 선택하세요.";
    }
    statusLine.textContent = status;
    return true;
  } catch (err) {
    errorLine.textContent = errorText(err);
    return false;
  } finally { button.disabled = false; }
}

document.querySelector("#open-settings").addEventListener("click", () => settingsDialog.showModal());
document.querySelector("#open-help").addEventListener("click", () => void showHelp());
const visibleViewport = window.visualViewport;
if (visibleViewport) {
  function fitDialogsToViewport() {
    const style = document.documentElement.style;
    // Some mobile browsers resize only the visual viewport when the keyboard opens.
    if (visibleViewport.scale === 1 && visibleViewport.height < window.innerHeight) {
      style.setProperty("--dialog-viewport-height", visibleViewport.height + "px");
      style.setProperty("--dialog-viewport-top", visibleViewport.offsetTop + "px");
    } else {
      style.removeProperty("--dialog-viewport-height");
      style.removeProperty("--dialog-viewport-top");
    }
  }
  visibleViewport.addEventListener("resize", fitDialogsToViewport);
  visibleViewport.addEventListener("scroll", fitDialogsToViewport);
  fitDialogsToViewport();
}
settingsDialog.addEventListener("close", () => {
  resetConfirm.hidden = true;
  resetBudget.setAttribute("aria-expanded", "false");
  modelSettings.reset();
  repositorySettings.reset();
  ledgerForm.reset();
  settingsError.textContent = "";
  settingsStatus.textContent = "";
  ledgerStatus.textContent = "";
  ledgerError.textContent = "";
  modeStatus.textContent = "";
});
async function changeMode({ currentTarget }) {
  const { mode } = currentTarget.dataset;
  if (mode === currentMode || modeSelector.getAttribute("aria-busy") === "true") return;
  modeFeedback.textContent = "";
  modeStatus.textContent = "";
  modeSelector.setAttribute("aria-busy", "true");
  try {
    const config = await api("/api/settings/mode", { mode });
    await applyConfig(config);
    if (!config.modeSaved) modeFeedback.textContent = "현재 앱에서는 모드를 전환했습니다. 다시 시작하면 마지막으로 저장한 모드가 적용됩니다.";
  } catch (err) {
    if (err.message === "model_keys_required") {
      const missing = ["openai", "claude"].filter((side) => !modelKeyStatus[side]);
      const providers = missing.map((side) => budgetLabels[side]).join("·");
      modeStatus.textContent = (providers || "OpenAI·Anthropic") + " API 키를 저장한 뒤 상단의 실제 API 실행을 선택하세요.";
      document.querySelector("#connection-settings").open = true;
      if (!settingsDialog.open) settingsDialog.showModal();
      if (missing.length) document.querySelector("#" + missing[0] + "-key").focus();
    } else modeFeedback.textContent = errorText(err);
  } finally { modeSelector.removeAttribute("aria-busy"); }
}
for (const button of modeOptions) button.addEventListener("click", changeMode);
modelSettings.addEventListener("submit", (event) => {
  event.preventDefault();
  const input = Object.fromEntries([...new FormData(modelSettings)].filter(([, value]) => value.trim()).map(([key, value]) => [key, value.trim()]));
  modelSettings.reset();
  void saveSettings("/api/settings/models", input, "입력한 모델 키를 저장했습니다.", event.submitter);
});
for (const button of document.querySelectorAll("[data-clear-model]")) {
  button.addEventListener("click", () => void saveSettings("/api/settings/models", { [button.dataset.clearModel]: null }, "저장한 모델 키를 삭제했습니다.", button));
}
repositorySettings.addEventListener("submit", async (event) => {
  event.preventDefault();
  const name = repositorySettings.elements.repository.value.trim();
  const token = repositorySettings.elements.token.value.trim();
  repositorySettings.elements.token.value = "";
  const saved = await saveSettings("/api/settings/repositories", { name, token }, "저장소 읽기 권한을 확인하고 연결했습니다.", event.submitter);
  if (saved) repositorySettings.reset();
});
ledgerForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const name = ledgerForm.elements.repository.value.trim();
  const token = ledgerForm.elements.token.value.trim();
  ledgerForm.elements.token.value = "";
  const saved = await saveSettings("/api/settings/ledger", { name, token }, "저장소와 이슈 읽기, 공개 범위를 확인하고 Ledger를 연결했습니다. 쓰기 권한은 기록을 켠 첫 검토에서 확인합니다.", event.submitter, ledgerMessages);
  if (saved) ledgerForm.reset();
});
repositorySelect.addEventListener("change", () => { updateRepositoryChoice(); invalidateDraft(); });

const materialLinkPanel = document.querySelector("#material-links");
const materialLinkChoices = document.querySelector("#material-link-choices");
const materialLinkStatus = document.querySelector("#material-link-status");
const excludedMaterialLinks = new Set();
let displayedMaterialLinks = [];

function updateMaterialLinkStatus() {
  const selected = displayedMaterialLinks.filter((url) => !excludedMaterialLinks.has(url)).length;
  materialLinkStatus.textContent = selected > MAX_MATERIAL_LINKS
    ? "링크는 최대 " + MAX_MATERIAL_LINKS + "개까지 읽을 수 있습니다. 일부 링크의 선택을 해제하세요."
    : selected + "개 선택";
}

function updateMaterialLinks() {
  const text = structuredFields.hidden ? narrative.value : councilForm.elements.materials.value;
  const repositories = new Set(connectedRepositories.map((name) => name.toLowerCase()));
  const links = materialLinks(text).filter((url) => !repositories.has(githubRepositoryLink(url)));
  if (links.length === displayedMaterialLinks.length && links.every((url, index) => url === displayedMaterialLinks[index])) return;
  displayedMaterialLinks = links;
  materialLinkChoices.replaceChildren();
  for (const url of links) {
    const label = document.createElement("label");
    label.className = "check-row material-link";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.name = "materialLink";
    checkbox.value = url;
    checkbox.checked = !excludedMaterialLinks.has(url);
    label.append(checkbox);
    appendText(label, "span", url);
    materialLinkChoices.append(label);
  }
  materialLinkPanel.hidden = links.length === 0;
  updateMaterialLinkStatus();
}

function showStep(current) {
  for (const node of document.querySelectorAll(".workflow [data-step]")) {
    if (node.dataset.step === current) node.setAttribute("aria-current", "step");
    else node.removeAttribute("aria-current");
  }
}

function updateReviewOptions(repository = repositoryForAgenda()) {
  const canFormat = apiReady && (structuredFields.hidden || Boolean(repository));
  document.querySelector("#formatter-fields").hidden = formatter.disabled = !canFormat;
  const record = !ledgerEnabled.disabled && ledgerEnabled.checked;
  ledgerOptions.hidden = ledgerOptions.disabled = !record;
  const domainOptions = document.querySelector("#web-domain-options");
  domainOptions.hidden = researchOption.disabled || !researchOption.checked;
  for (const input of domainLists) input.disabled = domainOptions.hidden;
  const note = document.querySelector("#format-cost");
  if (!canFormat) {
    note.textContent = "";
    return;
  }
  const { model } = JSON.parse(formatter.value);
  note.textContent = repository
    ? model + "에 안건을 보내 자료를 고릅니다. 근거 확인 요청도 예산에 반영됩니다."
    : model + "에 원문을 보내 안건을 정리합니다. 모델 요청 1회가 예산에 반영됩니다.";
}

let estimateTimer;
let estimateVersion = 0;
function queueEstimate() {
  clearTimeout(estimateTimer);
  const version = ++estimateVersion;
  const output = document.querySelector("#round-estimate");
  if (!apiReady) { output.textContent = ""; return; }
  estimateTimer = setTimeout(async () => {
    try {
      const roles = Object.fromEntries(Object.entries(roleSelects).map(([role,s]) => [role, JSON.parse(s.value)]));
      const data = new FormData(councilForm);
      const brief = structuredFields.hidden ? { title: "—", question: narrative.value.trim().slice(0, 12000) || "—", materials: narrative.value } :
        { ...directBrief(data), title: data.get("title")?.trim() || "—", question: data.get("question")?.trim() || "—" };
      const { estimate } = await api("/api/review-estimate", { ...brief, maxRounds: Number(data.get("maxRounds")), narrator: roles.narrator.provider, roles });
      if (version === estimateVersion && estimate) output.textContent = "선택한 최대 라운드와 보고서 수정 2회 기준 추정 · " +
        Object.entries(estimate).map(([side, n]) => budgetLabels[side] + " " + usd.format(n)).join(" / ") + " · 준비·조사·재시도·조건 확인 별도";
    } catch { if (version === estimateVersion) output.textContent = "안건 확인에서 예상 비용을 확인할 수 있습니다."; }
  }, 350);
}

function resetReviewOptions() {
  for (const select of Object.values(roleSelects)) select.value = [...select.options].find((option) => option.defaultSelected).value;
  showSameModelNote();
  researchOption.checked = ledgerEnabled.checked = false;
  for (const input of domainLists) {
    input.value = "";
    input.setCustomValidity("");
  }
  councilForm.elements.maxRounds.value = "3";
  ledgerRequestId = undefined;
  councilForm.elements.ledgerMode.value = "metadata_only";
  updateReviewOptions();
}

function showBudgetSettings(err) {
  if (budgetSection.hidden) return;
  budgetMessage.textContent = errorText(err);
  budgetSettings.open = true;
  if (!settingsDialog.open) settingsDialog.showModal();
  budgetSettings.querySelector("summary").focus();
}

function invalidateDraft() {
  draftVersion++;
  ledgerRequestId = undefined;
  preparation = undefined;
  if (!preview.hidden) webApprovalForm.reset();
  preview.hidden = true;
  showStep("draft");
}

function setInputMode(manual, brief) {
  if (manual && brief) {
    for (const name of ["title", "question", "criteria", "materials", ...Object.keys(scopeLabels)]) councilForm.elements[name].value = brief[name] ?? "";
    councilForm.elements.options.value = brief.options.join("\n");
  } else if (manual && !councilForm.elements.materials.value) councilForm.elements.materials.value = narrative.value;
  structuredFields.hidden = !manual;
  structuredFields.disabled = !manual;
  document.querySelector("#narrative-fields").hidden = manual;
  narrative.disabled = manual;
  if (manual && brief && cachedRepositoryReview) {
    cachedRepositoryReview.context = repositoryContext(directBrief(new FormData(councilForm)));
  }
  inputMode.setAttribute("aria-expanded", String(manual));
  inputMode.textContent = manual ? "서술형으로 입력" : "정해진 형식으로 직접 입력";
  prepareButton.textContent = manual ? "실행 내용 확인" : "안건 정리";
  (manual ? councilForm.elements.title : narrative).focus();
  updateMaterialLinks();
  updateRepositoryChoice();
  invalidateDraft();
}

councilForm.addEventListener("input", ({ target }) => {
  queueEstimate();
  if (target === roleSelects.reviewer1 || target === roleSelects.reviewer2) showSameModelNote();
  if (["narrative", "materials"].includes(target.name)) {
    updateMaterialLinks();
    updateRepositoryChoice();
  }
  if (target.name === "materialLink") {
    if (target.checked) excludedMaterialLinks.delete(target.value);
    else excludedMaterialLinks.add(target.value);
    updateMaterialLinkStatus();
  }
  if (domainLists.includes(target)) target.setCustomValidity("");
  if (reviewOptions.contains(target)) updateReviewOptions();
  invalidateDraft();
});
updateMaterialLinks();
inputMode.addEventListener("click", () => setInputMode(structuredFields.hidden, preparation?.brief));
document.querySelector("#edit-brief").addEventListener("click", () => {
  if (preparation) setInputMode(true, preparation.brief);
});

function updateWebApprovalScope() {
  const agenda = webApprovalForm.elements.scope.value === "agenda";
  document.querySelector("#web-question-fields").hidden = agenda;
  webQuestion.disabled = agenda;
  webAgendaDetails.hidden = !agenda;
}

function showWebApproval({ brief, web_research: web }) {
  webApprovalForm.reset();
  webQuestion.setCustomValidity("");
  webApprovalForm.hidden = !web;
  startWebButton.hidden = !web;
  startButton.classList.toggle("secondary", Boolean(web));
  startButton.textContent = web ? "공통 자료로 검토 시작" : "이 내용으로 시작";
  if (!web) return;
  const domainScope = document.querySelector("#web-domain-scope");
  domainScope.replaceChildren();
  for (const [key, label] of [["allowed_domains", "허용 도메인"], ["blocked_domains", "차단 도메인"]]) {
    if (brief.domains[key]?.length) appendText(domainScope, "p", label + " · " + brief.domains[key].join(", ")).className = "hint";
  }
  if (brief.domains.allowed_domains?.length && brief.domains.blocked_domains?.length) {
    appendText(domainScope, "p", "검색에는 허용 목록을 보내고, 앱은 검색 결과에서 차단 도메인을 제외합니다.").className = "hint";
  }
  domainScope.hidden = !domainScope.children.length;
  webApprovalForm.querySelector('[value="agenda"]').disabled = Boolean(web.agenda_blocked);
  document.querySelector("#web-agenda-note").textContent = {
    repository: "저장소 자료가 연결된 안건은 웹 조사에 공개 질문만 보낼 수 있습니다.",
    source_failure: "읽지 못한 공통 자료가 있는 안건은 웹 조사에 공개 질문만 보낼 수 있습니다."
  }[web.agenda_blocked] ?? "결정할 질문, 판단 기준, 직접 입력한 자료와 링크 발췌를 두 검토자의 웹 조사에 보냅니다.";
  const shared = document.querySelector("#web-share-brief");
  shared.replaceChildren();
  if (!web.agenda_blocked) {
    for (const [label, value] of [["결정할 질문", brief.question], ["판단 기준", brief.criteria], ...Object.entries(scopeLabels).map(([k, label]) => [label, brief[k]]), ["직접 입력한 자료", brief.materials]]) {
      if (!value) continue;
      appendText(shared, "dt", label);
      appendText(shared, "dd", value);
    }
  }
  const sources = document.querySelector("#web-share-sources");
  sources.replaceChildren();
  for (const { id, url, excerpt } of web.public_sources) {
    const row = document.createElement("li");
    appendText(row, "strong", url ? id + " · " + url : id);
    appendText(row, "p", excerpt);
    sources.append(row);
  }
  sources.hidden = !web.public_sources.length;
  updateWebApprovalScope();
}

webApprovalForm.addEventListener("change", updateWebApprovalScope);
webQuestion.addEventListener("input", () => webQuestion.setCustomValidity(""));

councilForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  updateMaterialLinks();
  const form = new FormData(councilForm);
  const domains = {};
  for (const input of domainLists) {
    const entries = [...new Set((form.get(input.name) ?? "").toLowerCase().split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
    if (entries.length > 20 || entries.some((host) => !/^(?:[a-z\d-]+\.)+[a-z\d-]+$/.test(host))) {
      input.setCustomValidity("도메인만 한 줄에 하나씩, 최대 20개까지 입력하세요. 예를 들어 docs.example.org를 입력할 수 있습니다.");
      input.reportValidity();
      return;
    }
    if (entries.length) domains[input.name] = entries;
  }
  const urls = form.getAll("materialLink");
  if (urls.length > MAX_MATERIAL_LINKS) {
    materialLinkStatus.scrollIntoView({ block: "nearest" });
    materialLinkChoices.querySelector("input:checked").focus();
    return;
  }
  const manual = !structuredFields.hidden;
  const repository = repositoryForAgenda();
  const direct = manual ? directBrief(form) : null;
  const directContext = direct && repository ? repositoryContext(direct) : undefined;
  const roles = Object.fromEntries(Object.entries(roleSelects).map(([role, select]) => [role, JSON.parse(select.value)]));
  const chosenFormatter = formatter.value;
  const reuse = manual && repository && cachedRepositoryReview?.name === repository &&
    cachedRepositoryReview.context === directContext && cachedRepositoryReview.formatterChoice === chosenFormatter;
  const version = ++draftVersion;
  prepareButton.disabled = true;
  prepareButton.textContent = manual ? "실행 내용 준비 중" : "안건 정리 중";
  prepareStatus.textContent = manual ? "검토에 사용할 자료를 확인하고 있습니다." : "원문에서 질문과 기준을 정리하고 있습니다.";
  runError.textContent = "";
  preview.hidden = true;
  try {
    if (manual && repository && !reuse) prepareStatus.textContent = "저장소에서 안건과 관련된 파일을 고르고 있습니다.";
    const ledger = { ledgerRepo: form.has("ledgerEnabled") ? form.get("ledgerRepo") : "", ledgerMode: form.get("ledgerMode") ?? "metadata_only" };
    const intent = ledger.ledgerRepo ? await api("/api/ledger-intents", { ...ledger, request_id: ledgerRequestId ??= crypto.randomUUID() }) : null;
    const structured = manual && (!repository || (reuse && !intent && !cachedRepositoryReview?.intent)) ? { brief: direct, formatter_model: reuse ? roles.formatter.model : null }
      : await api("/api/briefs/structure", { text: manual ? directContext : form.get("narrative"), narrator: roles.narrator.provider, roles,
        ledger_intent: intent?.id, ...(manual ? { repositoryOnly: true } : {}),
        ...(repository ? { repository } : {}) });
    if (version !== draftVersion) return;
    if (structured.repository_review_id) {
      cachedRepositoryReview = { name: repository, intent: intent?.id, id: structured.repository_review_id, context: directContext, formatterChoice: chosenFormatter };
      excludedRepositoryFiles = new Set();
    }
    const useWeb = form.has("research");
    if (repository) prepareStatus.textContent = "결정에 필요한 근거가 있는지 확인하고 있습니다.";
    else if (urls.length) prepareStatus.textContent = "선택한 링크를 읽고 있습니다.";
    const payload = {
      ...(direct ?? structured.brief), urls,
      ...(repository && cachedRepositoryReview ? { repository_review_id: cachedRepositoryReview.id } : {}),
      ...(structured.formatting_id ? { formatting_id: structured.formatting_id } : {}),
      narrator: roles.narrator.provider, roles, research: useWeb ? "web" : "none", domains,
      ...ledger, ledger_intent: intent?.id, maxRounds: Number(form.get("maxRounds"))
    };
    const prepared = await api("/api/preparations", payload);
    assessmentPayload = payload;
    if (version !== draftVersion) return;
    preparation = prepared;
    document.querySelector("#preview-title").textContent = preparation.brief.title;
    const context = [prepared.web_research ? "웹 조사 선택 대기" : "공통 자료로 검토"];
    if (currentMode === "demo") context.unshift("모의 실행");
    if (structured.truncated) context.push(structured.truncated_fields.map((key) => scopeLabels[key]).join(", ") +
      " · 길이 제한으로 잘렸습니다. ‘안건 수정’에서 확인하고 고칠 수 있습니다.");
    if (structured.formatter_model) context.push((manual ? "파일 선택 " : "안건 정리 ") + structured.formatter_model);
    document.querySelector("#preview-summary").textContent = context.join(" · ");
    document.querySelector("#preview-same-model").hidden = !prepared.same_model;
    const brief = document.querySelector("#preview-brief");
    brief.replaceChildren();
    for (const [label, value] of [["결정할 질문", preparation.brief.question], ["판단 기준", preparation.brief.criteria],
      ...Object.entries(scopeLabels).map(([k, label]) => [label, preparation.brief[k]]), ["선택지", preparation.brief.options.join("\n")], ["보고서 작성자", roles.narrator.model],
      ["검토자 1", roles.reviewer1.model], ["검토자 2", roles.reviewer2.model]]) {
      if (value) { appendText(brief, "dt", label); appendText(brief, "dd", value); }
    }
    const materials = document.querySelector("#preview-materials");
    materials.replaceChildren();
    const expected = ["교차 검토 최대 " + preparation.brief.maxRounds + "라운드 · 첫 라운드로 마치면 모델 요청 7회"];
    if (preparation.research_requests) expected.push("웹 조사 선택 시 모델 요청 최대 " + preparation.research_requests + "회");
    if (preparation.base_reserve_usd) expected.push("기본 검토 비용 사전 추정 " + Object.entries(preparation.base_reserve_usd)
      .map(([side, amount]) => budgetLabels[side] + " " + usd.format(amount)).join(" / "));
    if (preparation.max_planned_review_usd) expected.push("선택한 라운드·수정 포함 예상액 (검색·재시도 별도) " +
      Object.entries(preparation.max_planned_review_usd).map(([side, amount]) => budgetLabels[side] + " " + usd.format(amount)).join(" / "));
    document.querySelector("#preview-cost").textContent = expected.join(" · ");
    showRepositoryReview(preparation);
    if (preparation.brief.materials) appendText(materials, "li", "직접 제출 자료 · " + preparation.brief.materials.slice(0, 400));
    for (const row of preparation.evidence.filter((evidence) => !evidence.repository)) appendText(materials, "li", (row.path ?? row.url) + " · " + row.preview);
    for (const row of preparation.source_failures) appendText(materials, "li", "읽기 실패 · " + row.url);
    document.querySelector("#preview-sources").hidden = !materials.children.length;
    document.querySelector("#preview-sources").open = Boolean(urls.length);
    showWebApproval(prepared);
    document.querySelector("#preview-error").textContent = "";
    preview.hidden = false;
    showStep("approve");
    focusReviewHeading("#preview-heading");
  } catch (err) {
    if (version === draftVersion) {
      if (["repository_review_expired", "formatting_expired"].includes(err.message)) cachedRepositoryReview = undefined;
      runError.textContent = "준비 실패 · " + errorText(err);
      if (budgetErrors.includes(err.message)) showBudgetSettings(err);
    }
  } finally {
    prepareButton.disabled = false;
    prepareButton.textContent = structuredFields.hidden ? "안건 정리" : "실행 내용 확인";
    prepareStatus.textContent = "";
    if (!manual || repository) void refreshBudget().catch(() => {});
  }
});

document.querySelector("#assess-files").onclick = async ({ currentTarget: button }) => {
  const draft = preparation;
  const ids = draft.evidence.filter((f) => f.repository && !excludedRepositoryFiles.has(f.id)).map((f) => f.id);
  if (!ids.length) return;
  button.disabled = true;
  const startButtons = [startButton, document.querySelector("#start-web")];
  startButtons.forEach((b) => b.disabled = true);
  try {
    const next = await api("/api/preparations", { ...assessmentPayload, preview_id: draft.id, assess_files: ids });
    if (draft === preparation) { preparation = next; excludedRepositoryFiles.clear(); showRepositoryReview(next); }
  } catch (error) { document.querySelector("#preview-error").textContent = errorText(error); }
  finally { button.disabled = false; startButtons.forEach((b) => b.disabled = false); }
};
function showRepositoryReview({ repository_review: review, evidence }) {
  const panel = document.querySelector("#repository-review");
  panel.hidden = !review;
  if (!review) return;
  const files = evidence.filter((row) => row.repository);
  document.querySelector("#repository-review-context").textContent = review.name + " · " + review.branch + " · " +
    review.revision.slice(0, 12) + (files.length ? " · 선택한 발췌문을 두 모델에 보냅니다." : " · 검토에 보낼 파일을 고르지 못했습니다.");
  const assessment = review.assessment;
  document.querySelector("#assess-files").hidden = !files.length || (assessment && assessment.status !== "preview_new") || files.length >= 12;
  const notes = {
    preview_new: "새 발췌문을 확인하세요. 근거 확인을 다시 누르면 선택한 자료를 정리 모델에 보냅니다.",
    sufficient: "준비한 자료로 결정에 영향을 주는 질문에 답할 수 있습니다.",
    no_target: "확보한 근거로 검토를 이어갈 수 있습니다.",
    unit_limit: "파일·구간이 12개에 도달했습니다. 확보한 자료를 검토에 사용합니다.",
    budget_limited: "기본 검토 예산을 확보하기 위해 추가 자료 수집을 마쳤습니다.",
    time_limited: "자료 확인 시간이 끝났습니다. 확보한 자료를 검토에 사용합니다.",
    assessment_unavailable: "근거 확인 응답을 받지 못했습니다. 확보한 자료를 검토에 사용합니다."
  };
  const status = document.querySelector("#repository-assessment");
  const updateStatus = () => {
    if (!assessment) { status.textContent = "근거 확인을 누르면 선택한 발췌문과 공통 자료를 안건 정리자에게 보냅니다. 바로 검토를 시작해도 됩니다."; return; }
    const excluded = files.filter(({ id }) => excludedRepositoryFiles.has(id)).length;
    const message = excluded ? "선택 해제한 자료 " + excluded + "개는 검토에서 제외됩니다." : notes[assessment.status];
    status.textContent = "처음 " + assessment.initial_count + "개 · 추가 " + assessment.added_count + "개" +
      (assessment.calls ? " · 근거 확인 " + assessment.calls + "회" : "") + " · " + message;
  };
  updateStatus();
  const questions = document.querySelector("#repository-open-questions");
  questions.replaceChildren();
  for (const question of assessment?.open_questions ?? []) appendText(questions, "li", "남은 질문 · " + question);
  questions.hidden = !questions.children.length;
  const list = document.querySelector("#repository-review-files");
  list.replaceChildren();
  for (const file of files) {
    const row = document.createElement("div");
    row.className = "repository-file";
    const label = document.createElement("label");
    label.className = "check-row material-link";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = !excludedRepositoryFiles.has(file.id);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) excludedRepositoryFiles.delete(file.id);
      else excludedRepositoryFiles.add(file.id);
      updateStatus();
    });
    label.append(checkbox);
    appendText(label, "span", evidenceLocation(file));
    const details = document.createElement("details");
    details.className = "disclosure";
    appendText(details, "summary", file.truncated ? "보낼 발췌문 보기" : "보낼 원문 보기");
    appendText(details, "pre", file.preview);
    row.append(label);
    if (review.reasons[file.id]) {
      appendText(row, "p", review.reasons[file.id]);
      row.lastElementChild.className = "hint";
    }
    row.append(details);
    list.append(row);
  }
  if (review.skipped.length) appendText(list, "p", "자료에서 제외된 파일 · " + review.skipped.join(", "));
}

const reviewReasons = {
  model_stage_failed: "응답을 받지 못한 단계가 있습니다. 해당 단계만 다시 시도할 수 있습니다.",
  output_limit: errorLabels.output_limit,
  api_budget_exhausted: errorLabels.api_budget_exhausted,
  provider_credits_exhausted: errorLabels.provider_credits_exhausted,
  research_failed: "조사에 문제가 있었습니다. 확보한 자료로 검토를 이어갈 수 있습니다.",
  conditions_pending: "상대 검토자가 아직 수락하거나 거절하지 않은 조건이 있습니다.",
  fidelity_unresolved: "검토자가 입장 재현이나 설명·실행 계획의 공정성에 대해 수정을 요청했습니다.",
  unverified_position_change: "확인하지 못한 새 근거가 합의에 영향을 주었습니다.",
  owner_questions: "다음 라운드에서 참고할 답을 입력하세요.",
  ledger_start_failed: "원장을 만들거나 확인하지 못해 검토 시작을 보류했습니다."
};

function showPlans(output, plans, option, t = koreanReport.t) {
  if (!plans?.length) return;
  const group = document.createElement("section");
  group.className = "report-positions";
  appendText(group, "h4", t("단계별 실행 계획 제안"));
  for (const plan of plans) {
    const title = appendText(group, "p", option(plan.option_id));
    title.className = "hint";
    const list = document.createElement("ol");
    list.className = "report-plan";
    for (const step of plan.steps) {
      const row = document.createElement("li");
      appendText(row, "strong", step.phase);
      appendText(row, "p", t("산출물") + " · " + step.deliverable);
      if (step.role) appendText(row, "p", t("담당 역할") + " · " + step.role);
      appendText(row, "p", t("통과 기준") + " · " + step.pass_criteria);
      if (step.evidence_ids.length) appendText(row, "p", t("자료") + " · " + step.evidence_ids.join(", ")).className = "hint";
      list.append(row);
    }
    group.append(list);
  }
  output.append(group);
}

function showRunReport(run, copy) {
  const { t, status } = copy;
  const name = (side) => reviewerName(run.roles, side, copy);
  const output = document.querySelector("#report-text");
  const evidence = document.querySelector("#run-evidence");
  output.replaceChildren();
  evidence.replaceChildren();
  const table = document.querySelector("#run-claim-table");
  const sources = document.querySelector("#run-sources");
  for (const element of [output, table, sources]) element.lang = copy.language;
  table.querySelector("h3").textContent = t("주장과 근거");
  table.querySelector(".table-wrap").setAttribute("aria-label", t("주장과 근거"));
  table.querySelector(".claim-cards").setAttribute("aria-label", t("주장과 근거"));
  sources.querySelector("h3").textContent = t("자료");
  const columns = ["발의", "분류", "주장", "근거", "자료 ID", "근거 공백 해소"];
  table.querySelectorAll("th").forEach((cell, index) => { cell.textContent = t(columns[index]); });
  showClaims(document.querySelector("#run-claims"), document.querySelector("#run-claim-cards"),
    (run.report?.body.claims ?? []).map((claim) => [
      name(claim.raised_by), status(claim.type), claim.claim, claim.evidence, claim.evidence_ids.join(", "), resolutionLabel(claim.resolution, copy)
    ]));
  document.querySelector("#run-claim-table").hidden = !run.report;
  document.querySelector("#run-sources").hidden = !run.report || !run.evidence.length;
  if (!run.report) return;
  const report = run.report.body;
  const option = (id) => report.options.find((item) => item.id === id)?.label ?? id ?? t("보류");
  appendText(output, "h3", report.title + " · " + report.version);
  appendText(output, "p", t("이 보고서는 자문이며 결정은 오너가 합니다."));
  for (const [key, value] of Object.entries(report.brief_scope ?? {})) appendText(output, "p", t(scopeLabels[key]) + " · " + value);
  const conclusion = document.createElement("section");
  conclusion.className = "report-positions report-conclusion";
  appendText(conclusion, "h4", t("결론"));
  for (const { text, items = [] } of conclusionRows({ body: report, outcome: run.outcome, agreement: run.agreement, confirmations: run.confirmations }, name, option, copy)) {
    appendText(conclusion, "p", text);
    if (!items.length) continue;
    const list = document.createElement("ul");
    list.className = "source-list";
    for (const value of items) appendText(list, "li", value);
    conclusion.append(list);
  }
  output.append(conclusion);
  if (run.roles) appendText(output, "p", t("보고서 작성자") + " · " + run.roles.narrator.model).className = "hint";
  if (report.same_model) appendText(output, "p", t("두 검토자가 같은 모델을 사용했습니다.")).className = "notice";
  for (const { title, lines, level } of deliberationSections(report, name, run.confirmations, copy)) {
    appendText(output, level === 3 ? "h5" : "h4", title); for (const line of lines) appendText(output, "p", line);
  }
  const judgments = document.createElement("details");
  appendText(judgments, "summary", t("주장별 판단"));
  for (const claim of report.claims) for (const row of claim.responses) {
    appendText(judgments, "p", [claim.id, name(row.participant), status(row.disposition), responseNote(row, copy),
      row.disposition === "unaddressed" ? t(row.evidence) : row.evidence, ...row.evidence_ids].filter(Boolean).join(" · "));
  }
  output.append(judgments);
  appendText(output, "h4", t("선택지 요약"));
  appendText(output, "p", report.narrative);
  showPlans(output, report.implementation_plans, option, t);
  const showPositions = (heading, positions) => {
    if (!positions.length) return;
    const group = document.createElement("div");
    group.className = "report-positions";
    appendText(group, "h4", heading);
    for (const position of positions) {
      const item = document.createElement("div");
      item.className = "report-position";
      appendText(item, "strong", name(position.participant) + " · " + position.label);
      appendText(item, "p", position.reason);
      for (const condition of position.conditions) appendText(item, "p", condition);
      group.append(item);
    }
    output.append(group);
  };
  showPositions(t("첫 입장과 변화"), (report.initial_positions ?? []).map((position) => {
    const review = report.positions.find(({ participant }) => participant === position.participant);
    const final = run.confirmations?.[position.participant];
    return { ...position, label: [option(position.option_id), ...(report.deliberation?.rounds.map((r) => option(r.positions.find((p) => p.side === position.participant)?.option_id)) ?? [option(review?.option_id)]),
      final ? final.new_option ?? option(final.option_id) : status("pending")].join(" → "),
      conditions: position.reservations ? [position.reservations] : [] };
  }));
  showPositions(t("교차 검토 시점의 입장"), report.positions.map((position) => ({
    ...position, label: option(position.option_id), conditions: position.conditions.map(({ id, text }) => id + " · " + text)
  })));
  showPositions(t("최종 확인"), Object.entries(run.confirmations ?? {}).map(([participant, answer]) => ({
    participant, reason: answer.reason,
    label: (answer.new_option ? t("미검토 선택지") + " · " + answer.new_option : option(answer.option_id)) +
      " · " + (answer.fidelity === "accurate" ? t("표현 확인") : t("표현 수정 요청")) +
      " · " + (answer.narrative_fair === "no" ? t("설명·계획 수정 요청") : t("설명·계획 확인")),
    conditions: [...answer.conditions, ...answer.new_unverified_claims.map((c) => t("미검증") + " · " + c.text),
      ...(answer.rebuttal ? [answer.rebuttal] : []), ...(answer.narrative_feedback ? [answer.narrative_feedback.passage, answer.narrative_feedback.reason] : [])]
  })));
  for (const row of run.evidence) showEvidence(evidence, row, copy);
}

function showRun(run, settled) {
  const copy = run.report ? reportCopy(reportLanguage(run.report.body, run.brief)) : koreanReport;
  document.querySelector("#progress-title").textContent = run.phase === "finished" ? copy.t("검토 결과") : copy.t("검토 진행");
  document.querySelector("#request-count").textContent = copy.language === "en" ? copy.t("모델 요청") + " · " + run.calls : "모델 요청 " + run.calls + "회";
  const reason = run.phase === "finished" && run.reason === "conditions_pending" ? null : reviewReasons[run.reason];
  document.querySelector("#run-status").textContent = [copy.t(phases[run.phase]), copy.status(run.outcome), copy.t(reason)].filter(Boolean).join(" · ");
  document.querySelector("#run-mode-note").textContent = copy.t("모의 실행 · 앱 내 예시 응답으로 생성한 보고서입니다.");
  document.querySelector("#run-mode-note").hidden = run.execution_mode !== "demo";
  const participants = document.querySelector("#participant-status");
  participants.replaceChildren();
  const statuses = { in_flight: "응답 대기", succeeded: "응답 완료", failed: "응답 확인 필요", idle: "대기" };
  const writing = run.phase === "narrating" && run.roles;
  for (const side of writing ? [run.narrator_slot] : ["openai", "claude"]) {
    const row = document.createElement("li");
    appendText(row, "strong", writing ? copy.t("보고서 작성자") + " · " + writing.narrator.model : reviewerName(run.roles, side, copy));
    appendText(row, "span", copy.t(statuses[run.slots[side]] ?? (settled ? "검토 대기 종료" : "이번 단계 대기")));
    participants.append(row);
  }
  document.querySelector("#run-usage").textContent = Object.entries(run.usage).map(([side, tokens]) =>
    labels[side] + " · 입력 " + tokens.input.toLocaleString() + " / 출력 " + tokens.output.toLocaleString())
    .concat(run.expire_at ? ["보관 기한 " + new Date(run.expire_at).toLocaleString()] : []).join(" · ");
  const research = document.querySelector("#research-status");
  document.querySelector("#research-heading").textContent = copy.t("독립 웹 조사 종료 사유");
  research.replaceChildren();
  for (const [side, stats] of Object.entries(run.research)) {
    const reason = researchEndLabel(stats, copy) || (stats.repository && researchEndLabel(stats.repository, copy));
    if (!reason) continue;
    const row = document.createElement("li");
    appendText(row, "strong", reviewerName(run.roles, side, copy));
    const searches = Number.isSafeInteger(stats.searches) ? " · " + copy.searches(stats.searches) : "";
    appendText(row, "p", reason + searches);
    const unresolved = (stats.decision_checks ?? []).filter((check) => !check.answer);
    if (unresolved.length) {
      const details = document.createElement("details");
      appendText(details, "summary", copy.t("미해결 질문") + " · " + unresolved.length);
      const list = document.createElement("ul");
      for (const { question } of unresolved) appendText(list, "li", question);
      details.append(list);
      row.append(details);
    }
    research.append(row);
  }
  research.closest("section").hidden = !research.childElementCount;
  const records = { pending: "Ledger 저장 대기", saving: "Ledger 저장 중", complete: "Ledger 저장 완료", "record incomplete": "Ledger 저장 미완료" };
  document.querySelector("#record-state").textContent = copy.t(records[run.record]) ?? "";

  showRunReport(run, copy);
  document.querySelector("#download-md").href = "/api/runs/" + run.id + "/report.md";
  document.querySelector("#download-md").hidden = !run.report;
  document.querySelector("#download-json").href = "/api/runs/" + run.id + "/export.json";
  document.querySelector("#exports").hidden = !settled;
  const questions = document.querySelector("#owner-questions");
  questions.replaceChildren();
  const answers = {};
  for (const q of run.owner_questions ?? []) {
    const label = appendText(questions, "label", reviewerName(run.roles, q.side) + " · " + q.question);
    const field = document.createElement("textarea"); field.maxLength = 2000;
    label.append(field); answers[q.id] = field;
  }
  const actions = document.querySelector("#actions");
  actions.replaceChildren();
  function add(action, label, secondary = false) {
    const button = document.createElement("button");
    button.textContent = label;
    if (secondary) button.className = "secondary";
    button.onclick = async () => {
      button.disabled = true;
      progressError.textContent = "";
      try {
        await api("/api/runs/" + run.id + "/actions", { action, action_id: crypto.randomUUID(), state_version: run.state_version,
          ...(action === "answer_questions" ? { answers: Object.fromEntries(Object.entries(answers).map(([id,f]) => [id,f.value])) } : {}) });
      } catch (err) {
        progressError.textContent = "요청 실패 · " + errorText(err);
        if (budgetErrors.includes(err.message)) showBudgetSettings(err);
      } finally {
        button.disabled = false;
        await monitor(run.id);
      }
    };
    actions.append(button);
  }
  if (run.phase === "waiting_for_owner") {
    if (["model_stage_failed", "output_limit"].includes(run.reason)) add("retry", "실패한 검토 재시도");
    if (run.reason === "api_budget_exhausted") add("retry", "예산 확인 후 계속");
    if (run.reason === "provider_credits_exhausted") add("retry", "크레딧 충전 후 계속");
    if (run.reason === "research_failed") add("draft", "확보된 자료로 초안 진행");
    if (run.reason === "fidelity_unresolved" && run.available.revise) add("revise", "보고서 수정과 양측 재확인 · 3회");
    if (run.reason === "ledger_start_failed") add("retry_ledger", "원장 연결 다시 확인");
    if (run.reason === "owner_questions") {
      add("answer_questions", "입력한 답으로 계속 · 빈 답은 건너뛰기");
      add("report_now", "답 없이 지금 보고서로", true);
    } else if (run.can_report_now) add("report_now", "완료한 라운드로 보고서 작성");
    if (run.available.check_conditions) add("check_conditions", "남은 조건 확인 · " + run.available.check_conditions + "회");
    if (run.reason !== "owner_questions") add("finish",
      run.agreement && run.agreement.option.status !== "pending" ? "현재 상태로 마치기" : "부분 결과로 종료", true);
  }
  if (run.phase === "finished" && run.record === "record incomplete") add("archive", "기록만 다시 저장");
  if (run.phase === "cross_review") add("report_now", "이번 라운드 후 보고서 작성", true);
  if (run.local_save_error) appendText(actions, "p", "로컬 저장에 실패했습니다. JSON을 다운로드해 보관하세요.");
  if (!settled) add("cancel", "검토 중단", true);
}

async function monitor(id) {
  if (!id || id !== viewedRunId) return;
  clearTimeout(pollTimer);
  const version = ++pollVersion;
  retryRunStatus.disabled = true;
  try {
    const run = await api("/api/runs/" + id);
    if (id !== viewedRunId || version !== pollVersion) return;
    pollFailures = 0;
    runReadStatus.textContent = "";
    retryRunStatus.hidden = true;
    runDetails.hidden = false;
    const settled = ["waiting_for_owner", "finished", "cancelled"].includes(run.phase);
    if ((settled && renderedVersion !== run.state_version) || Date.now() - lastBudgetRefresh > 1500) {
      lastBudgetRefresh = Date.now();
      void refreshBudget().catch(() => {});
    }
    if (renderedVersion !== run.state_version) {
      showRun(run, settled);
      renderedVersion = run.state_version;
    }
    if (!settled || run.record === "saving") pollTimer = setTimeout(() => void monitor(id), 650);
  } catch (err) {
    if (id !== viewedRunId || version !== pollVersion) return;
    if (err.status === 404) {
      rememberRun(null);
      viewedRunId = undefined;
      runDetails.hidden = retryRunStatus.hidden = true;
      document.querySelector("#request-count").textContent = "";
      document.querySelector("#progress-title").textContent = "이전 검토";
      runReadStatus.textContent = "이전 검토를 찾을 수 없습니다. 앱이 재시작되었거나 검토 보관 기간이 지났습니다.";
      showStep("draft");
      return;
    }
    retryRunStatus.hidden = false;
    const delay = runReadBackoff[pollFailures++];
    runReadStatus.textContent = delay ? "검토 상태를 불러오지 못해 잠시 뒤 다시 확인합니다." :
      "검토 상태를 불러오지 못했습니다. 로컬 앱 연결을 확인한 뒤 다시 조회하세요.";
    if (delay) pollTimer = setTimeout(() => void monitor(id), delay);
  } finally {
    if (version === pollVersion) retryRunStatus.disabled = false;
  }
}

async function openRun(id, focus = true) {
  viewedRunId = id;
  rememberRun(id);
  renderedVersion = undefined;
  pollFailures = 0;
  progress.hidden = false;
  runDetails.hidden = retryRunStatus.hidden = true;
  document.querySelector("#progress-title").textContent = "검토 진행";
  document.querySelector("#request-count").textContent = "";
  progressError.textContent = "";
  runReadStatus.textContent = "검토 상태를 불러오는 중입니다.";
  showStep("review");
  await monitor(id);
  if (focus && viewedRunId === id) focusReviewHeading("#progress-title");
}

retryRunStatus.addEventListener("click", () => {
  pollFailures = 0;
  void monitor(viewedRunId);
});

async function startReview(button, webApproval) {
  if (!preparation || startButton.disabled) return;
  const draft = preparation;
  const label = button.textContent;
  startButton.disabled = startWebButton.disabled = true;
  button.textContent = "검토 시작 중";
  const previewError = document.querySelector("#preview-error");
  previewError.textContent = "";
  try {
    const run = await api("/api/runs", { preparation_id: draft.id, web_approval: webApproval,
      excluded_repository_files: draft.repository_review ? [...excludedRepositoryFiles] : [] });
    if (preparation === draft) {
      webApprovalForm.reset();
      preview.hidden = true;
      resetReviewOptions();
    }
    await openRun(run.id);
  } catch (err) {
    previewError.textContent = "시작 실패 · " + errorText(err);
    if (budgetErrors.includes(err.message)) showBudgetSettings(err);
  } finally {
    startButton.disabled = startWebButton.disabled = false;
    if (preparation === draft) button.textContent = label;
    else if (button === startWebButton) button.textContent = "이번 검토에 승인하고 시작";
  }
}

startButton.addEventListener("click", () => void startReview(startButton));
webApprovalForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (webApprovalForm.hidden) return;
  const scope = webApprovalForm.elements.scope.value;
  if (scope === "agenda") {
    void startReview(startWebButton, { scope });
    return;
  }
  const question = webQuestion.value.trim();
  if (!question) {
    webQuestion.setCustomValidity(errorLabels.public_question_required);
    webQuestion.reportValidity();
    return;
  }
  void startReview(startWebButton, { scope, question });
});

loadWorkspace().catch(() => {
  error.textContent = "로컬 앱 설정을 불러올 수 없습니다.";
});
