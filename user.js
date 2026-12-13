/************************************************************
 * UNIVERSITY EVENT VENUE RESERVATION SYSTEM
 * USER PORTAL JAVASCRIPT  (matches user.html + Apps Script backend)
 ************************************************************/

const API_URL = "https://script.google.com/macros/s/AKfycbw317MK_8N46nCIe7xcK6W23aw6_BXQMJmxp2w6A_iQDnegJQbv59T3V6prr2KbxjrRXA/exec";
// ---- Administrator contact details (edit these) ----
const ADMIN_CONTACT = {
  email: "eivannimer29@gmail.com",
  phone: "+63 916 204 0487",
  office: "Office of Vice President for Academics, JEP Building",
  hours: "Monday to Friday, 8:00 AM - 5:00 PM"
};

const USER_SESSION_KEY = "eventVenueUserSession";
const USER_PAGE_KEY = "eventVenueUserPage";   // remembers the open page after refresh

let session = null;          // { token, expiresAt, user }
let venues = [];
let reservations = [];
let calendarEvents = [];
let notifications = [];
let calendarDate = new Date();
let reservationToCancel = null;
let pendingPhoto;            // undefined = unchanged, "" = remove, data URL = new photo

const $ = (id) => document.getElementById(id);
const val = (id) => ($(id) ? $(id).value.trim() : "");

/* ---------- helpers ---------- */

function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
  })[c]);
}

function refreshIcons() {
  if (window.lucide) lucide.createIcons();
}

function showToast(message, type = "success") {
  const container = $("toastContainer");
  const toast = document.createElement("div");
  toast.className = "toast " + type;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => toast.remove(), 3500);
}

// Understands "09:00", "9:00:00" and "1899-12-30 09:00:00" -> "9:00 AM".
function parseClock(t) {
  const match = String(t || "").match(/(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const h = Number(match[1]), m = Number(match[2]);
  return h > 23 || m > 59 ? null : { h, m };
}

function formatTime(t) {
  if (!t) return "";
  const c = parseClock(t);
  if (!c) return t;
  return `${((c.h + 11) % 12) + 1}:${String(c.m).padStart(2, "0")} ${c.h >= 12 ? "PM" : "AM"}`;
}

// "9:00 AM - 12:30 PM"
function formatTimeRange(start, end) {
  return `${formatTime(start)} - ${formatTime(end)}`;
}

// "3 hrs 30 mins"
function formatDuration(start, end) {
  const a = parseClock(start), b = parseClock(end);
  if (!a || !b) return "";
  const total = (b.h * 60 + b.m) - (a.h * 60 + a.m);
  if (total <= 0) return "";
  const hrs = Math.floor(total / 60), mins = total % 60;
  return [hrs ? `${hrs} hr${hrs > 1 ? "s" : ""}` : "", mins ? `${mins} min${mins > 1 ? "s" : ""}` : ""]
    .filter(Boolean).join(" ");
}

function localDateString(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function formatDate(d) {
  if (!d) return "";
  const date = new Date(String(d).substring(0, 10) + "T00:00:00");
  return isNaN(date) ? d : date.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

// "Rejected" is shown to users as "Disapproved" (the stored value is unchanged).
function statusLabel(status) {
  return String(status) === "Rejected" ? "Disapproved" : status;
}

function badge(status) {
  return `<span class="status-badge status-${esc(String(status).toLowerCase())}">${esc(statusLabel(status))}</span>`;
}

function setButtonBusy(form, busy) {
  const btn = form && form.querySelector('button[type="submit"]');
  if (btn) btn.disabled = busy;
}

/* ---------- API ---------- */

/* ---------- speed: remember the last answers for this tab ---------- */
const DATA_PREFIX = "uvUser_";
const CACHED_READS = ["userGetDashboard", "userGetVenues", "userGetReservations", "userGetCalendar", "userGetNotifications"];
const pendingReads = new Map();   // identical requests share one trip

function cached(action) {
  try { return JSON.parse(sessionStorage.getItem(DATA_PREFIX + action)); } catch (e) { return null; }
}

function clearCachedData() {
  pendingReads.clear();
  CACHED_READS.forEach(a => sessionStorage.removeItem(DATA_PREFIX + a));
}

function sharedRead(action, data, send) {
  if (!CACHED_READS.includes(action)) {
    // Something was changed, so the remembered answers are out of date.
    if (!/get|summary|message/i.test(action)) clearCachedData();
    return send();
  }
  const key = action + JSON.stringify(data);
  if (pendingReads.has(key)) return pendingReads.get(key);
  const request = send().then(result => {
    if (pendingReads.get(key) === request) {
      try { sessionStorage.setItem(DATA_PREFIX + action, JSON.stringify(result)); } catch (e) { /* full */ }
    }
    return result;
  }).finally(() => { if (pendingReads.get(key) === request) pendingReads.delete(key); });
  pendingReads.set(key, request);
  return request;
}

async function api(action, data = {}, { silent = false } = {}) {
  try {
    return await sharedRead(action, data, async () => {
      const response = await fetch(API_URL, {
        method: "POST",
        // No Content-Type header on purpose: avoids a CORS preflight that Apps Script cannot answer.
        body: JSON.stringify({ action, token: session ? session.token : "", ...data })
      });
      if (!response.ok) throw new Error("Server connection failed.");
      const result = await response.json();
      if (result.success === false) throw new Error(result.message || "Request failed.");
      return result;
    });
  } catch (error) {
    console.error("API error (" + action + "):", error);
    if (/portal is currently closed/i.test(error.message)) {
      // The admin closed the portal: sign out and show the reason on the login page.
      checkPortalStatus();
    }
    if (/session/i.test(error.message) && session) {
      clearSession();
      showAuth("login");
    }
    if (!silent) showToast(error.message || "Unable to connect to the server.", "error");
    throw error;
  }
}

/* ---------- session ---------- */

function saveSession(s) {
  session = s;
  localStorage.setItem(USER_SESSION_KEY, JSON.stringify(s));
}

function loadSession() {
  try {
    const s = JSON.parse(localStorage.getItem(USER_SESSION_KEY));
    if (s && s.token && s.expiresAt > Date.now()) { session = s; return s; }
  } catch (e) { /* ignore */ }
  localStorage.removeItem(USER_SESSION_KEY);
  clearCachedData();
  return null;
}

function clearSession() {
  if (window.clearSavedFilters) window.clearSavedFilters();
  stopMessagePolling();
  clearCachedData();
  session = null;
  localStorage.removeItem(USER_PAGE_KEY);
  localStorage.removeItem(USER_SESSION_KEY);
}

/* ---------- auth screens ---------- */

/* ---------- portal closed by the admin ---------- */

function portalTimes(state) {
  const opens = state.openAt
    ? `Opens again ${formatDate(state.openAt.slice(0, 10))}, ${formatTime(state.openAt.slice(11, 16))}` : "";
  return [state.closedAt ? "Closed since " + state.closedAt : "", opens].filter(Boolean).join(" · ");
}

function applyPortalStatus(state) {
  const closed = !!(state && state.closed);

  $("portalClosedBanner").classList.toggle("hidden", !closed);

  if (closed) {
    $("portalClosedReason").textContent = state.reason || "The administrator has temporarily closed the portal.";
    $("portalClosedSince").textContent = portalTimes(state);
  }

  // No logging in or registering while closed.
  ["loginForm", "registerForm"].forEach(id => {
    $(id).querySelectorAll('input, select, textarea, button[type="submit"]')
      .forEach(el => { el.disabled = closed; });
  });
}

async function loadPortalStatus() {
  try {
    applyPortalStatus(await api("getPortalStatus", {}, { silent: true }));
  } catch (err) { /* keep the page as it is */ }
}

// Asks the server whether the portal is open. If the admin closed it while
// the user is logged in, sign them out and show a pop-up with the reason.
async function checkPortalStatus() {
  let state;

  try {
    state = await api("getPortalStatus", {}, { silent: true });
  } catch (err) { return; }

  const wasLoggedIn = !!session;

  applyPortalStatus(state);

  if (state.closed && wasLoggedIn) {
    clearSession();
    showAuth("login");
    $("portalClosedModalReason").textContent = state.reason || "The administrator has temporarily closed the portal.";
    $("portalClosedModalSince").textContent = portalTimes(state);
    openModal("portalClosedModal");
  }
}

function showAuth(form) {
  $("appScreen").classList.add("hidden");
  $("authScreen").classList.remove("hidden");
  ["loginForm", "registerForm", "forgotForm"].forEach(id => $(id).classList.add("hidden"));
  $(form + "Form").classList.remove("hidden");
  if (form === "forgot") showForgotStep(1);
  loadPortalStatus();
}

function showApp() {
  $("authScreen").classList.add("hidden");
  $("appScreen").classList.remove("hidden");
  updateUserInfo();
  startMessagePolling();
  // Start with the last known data while fresh data loads.
  venues = cached("userGetVenues")?.venues || venues;
  reservations = cached("userGetReservations")?.reservations || reservations;
  calendarEvents = cached("userGetCalendar")?.reservations || calendarEvents;
  api("userGetReservations", {}, { silent: true })
    .then(r => { reservations = r.reservations || []; }).catch(() => {});
  restoreDraft();
  const savedPage = localStorage.getItem(USER_PAGE_KEY);
  const startPage = savedPage && PAGE_TITLES[savedPage] ? savedPage : "dashboard";
  showPage(startPage);
  // The dashboard already returns the unread count; other pages need it.
  if (startPage !== "dashboard") refreshBadge();
  // Warm the venue list in the background so Venues / Reserve open instantly.
  if (startPage !== "venues" && startPage !== "reservation") {
    setTimeout(() => { if (!venues.length) loadVenues(true); }, 800);
  }
}

function isPresident() {
  return val("regRole") === "Student Organization President";
}

function toggleRegisterFields() {
  // Student organization presidents fill in an organization name;
  // Deans and Program Heads fill in a department / college.
  const isOrganization = val("regRole") === "Student Organization President";
  $("organizationField").classList.toggle("hidden", !isOrganization);
  $("regOrganization").required = isOrganization;
  $("departmentField").classList.toggle("hidden", isOrganization);
  $("regDepartment").required = !isOrganization;
}

async function handleRegister(e) {
  e.preventDefault();
  const form = e.target;
  const fullName = val("regName").split(/\s+/);
  const firstName = fullName.shift() || "";
  const lastName = fullName.join(" ") || firstName;

  if (val("regPassword") !== val("regConfirmPassword")) {
    return showToast("Passwords do not match.", "error");
  }

  setButtonBusy(form, true);
  try {
    const result = await api("userRegister", {
      firstName, lastName,
      userType: val("regRole"),
      // Organization only for presidents; department only for the others.
      organization: isPresident() ? val("regOrganization") : "",
      department: isPresident() ? "" : val("regDepartment"),
      email: val("regEmail"),
      contactNumber: val("regContact"),
      password: $("regPassword").value
    });
    showToast(result.message || "Account created.");
    form.reset();
    toggleRegisterFields();
    showAuth("login");
  } catch (err) { /* toast shown */ }
  setButtonBusy(form, false);
}

async function handleLogin(e) {
  e.preventDefault();
  const form = e.target;
  setButtonBusy(form, true);
  try {
    const result = await api("userLogin", {
      email: val("loginEmail"),
      password: $("loginPassword").value
    });
    saveSession({ token: result.token, expiresAt: result.expiresAt, user: result.user });
    form.reset();
    localStorage.removeItem(USER_PAGE_KEY);
    showToast("Welcome back!");
    showApp();
  } catch (err) { /* toast shown */ }
  setButtonBusy(form, false);
}

let resetEmail = "";

function showForgotStep(step) {
  $("forgotPasswordForm").classList.toggle("hidden", step !== 1);
  $("resetPasswordForm").classList.toggle("hidden", step !== 2);
  $("forgotHint").textContent = step === 1
    ? "Enter your registered email address. We will email you a 6-digit code."
    : "Enter the 6-digit code we emailed you and choose a new password.";
}

async function handleForgot(e) {
  e.preventDefault();
  try {
    const email = val("forgotEmail");
    const result = await api("userForgotPassword", { email });
    resetEmail = email;
    showToast(result.message, "success");
    showForgotStep(2);
  } catch (err) { /* toast shown */ }
}

async function handleResetPassword(e) {
  e.preventDefault();
  if ($("resetNewPassword").value !== $("resetConfirmPassword").value) {
    showToast("The passwords do not match.", "error");
    return;
  }
  try {
    const result = await api("userResetPassword", {
      email: resetEmail,
      code: val("resetCode"),
      newPassword: $("resetNewPassword").value
    });
    showToast(result.message, "success");
    $("resetPasswordForm").reset();
    $("forgotPasswordForm").reset();
    showForgotStep(1);
    showAuth("login");
    if ($("loginEmail")) $("loginEmail").value = resetEmail;
  } catch (err) { /* toast shown */ }
}

async function handleLogout() {
  const ok = await uiConfirm("You will need to sign in again to manage your reservations.", {
    title: "Log out?", confirmText: "Log out", cancelText: "Stay signed in", danger: true, icon: "logout"
  });
  if (!ok) return;
  try { await api("userLogout", {}, { silent: true }); } catch (e) { /* ignore */ }
  clearDraft();   // do not leave a half-filled form behind on a shared computer
  clearSession();
  showAuth("login");
  showToast("You have been logged out.");
}

/* ---------- user info ---------- */

function updateUserInfo() {
  const u = session.user;
  const fullName = `${u.firstName} ${u.lastName}`.trim();
  const initials = fullName.split(/\s+/).map(p => p[0]).join("").slice(0, 2).toUpperCase() || "U";

  ["topbarUserName", "profileDisplayName"].forEach(id => $(id).textContent = fullName);
  ["topbarUserRole", "profileDisplayRole"].forEach(id => $(id).textContent = u.userType);
  const photo = pendingPhoto !== undefined ? pendingPhoto : (u.profilePhoto || "");
  ["topbarAvatar", "profileAvatar"].forEach(id => setAvatar($(id), photo, initials));
  $("profilePhotoRemove").classList.toggle("hidden", !photo);
  $("welcomeName").textContent = u.firstName;
}

/* ---------- avatar / profile photo ---------- */

function setAvatar(el, photo, initials) {
  if (!el) return;
  if (photo) {
    el.style.backgroundImage = 'url("' + photo + '")';
    el.classList.add("has-photo");
    el.textContent = "";
  } else {
    el.style.backgroundImage = "";
    el.classList.remove("has-photo");
    el.textContent = initials;
  }
}

// Crops to a centered square and shrinks the image so it fits in a Google Sheets cell.
function resizeImage(file, size = 192) {
  return new Promise((resolve, reject) => {
    if (!/^image\/(png|jpe?g|webp)$/i.test(file.type)) return reject(new Error("Please choose a JPG, PNG or WEBP image."));
    if (file.size > 8 * 1024 * 1024) return reject(new Error("Image is too large (max 8 MB)."));
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read the image."));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("Could not open the image."));
      img.onload = () => {
        const side = Math.min(img.width, img.height);
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = size;
        canvas.getContext("2d").drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, size, size);
        resolve(canvas.toDataURL("image/jpeg", 0.82));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

async function handlePhotoPicked(e) {
  const file = e.target.files && e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    pendingPhoto = await resizeImage(file);
    updateUserInfo();
    showToast("Photo ready. Click Save Changes to keep it.", "warning");
  } catch (err) { showToast(err.message, "error"); }
}

function removePhoto() {
  pendingPhoto = "";
  updateUserInfo();
  showToast("Photo removed. Click Save Changes to confirm.", "warning");
}

/* ---------- navigation ---------- */

const PAGE_TITLES = {
  dashboard: ["Dashboard", "Overview of your reservations."],
  venues: ["Browse Venues", "Explore available university venues."],
  reservation: ["Reserve a Venue", "Submit a new reservation request."],
  myReservations: ["My Reservations", "Track your reservation requests."],
  completed: ["Completed Events", "Events that have already taken place."],
  calendar: ["Reservation Calendar", "View your event schedule."],
  notifications: ["Notifications", "Updates about your requests."],
  profile: ["My Profile", "Manage your account information."],
  contact: ["Contact Admin", "Get help from the administrator."]
};

// Fills every contact spot (login page and Contact Admin page).
function renderAdminContact() {
  document.querySelectorAll("[data-contact]").forEach(el => {
    el.textContent = ADMIN_CONTACT[el.dataset.contact] || "";
  });

  document.querySelectorAll("[data-contact-link]").forEach(el => {
    const type = el.dataset.contactLink;
    el.href = type === "email"
      ? "mailto:" + ADMIN_CONTACT.email
      : "tel:" + ADMIN_CONTACT.phone.replace(/[^\d+]/g, "");
  });

  const name = session && session.user ? session.user.fullName : "";

  const mail = subject =>
    "mailto:" + ADMIN_CONTACT.email +
    "?subject=" + encodeURIComponent(subject) +
    "&body=" + encodeURIComponent("Hello Admin,\n\n\n\nThank you,\n" + name);

  const button = $("contactEmailBtn");
  if (button) button.href = mail("Venue reservation help");

  document.querySelectorAll("[data-contact-topic]").forEach(el => {
    el.href = mail(el.dataset.contactTopic);
  });
}

function showPage(name) {
  if (name !== "profile" && pendingPhoto !== undefined) { pendingPhoto = undefined; updateUserInfo(); }
  if (!session) return;
  if (PAGE_TITLES[name]) localStorage.setItem(USER_PAGE_KEY, name);

  document.querySelectorAll(".page-section").forEach(s => s.classList.add("hidden"));
  const page = $("page-" + name);
  if (page) page.classList.remove("hidden");

  document.querySelectorAll(".sidebar .nav-item[data-page]").forEach(b =>
    b.classList.toggle("active", b.dataset.page === name));

  const [title, subtitle] = PAGE_TITLES[name] || PAGE_TITLES.dashboard;
  $("pageTitle").textContent = title;
  $("pageSubtitle").textContent = subtitle;

  closeSidebar();
  window.scrollTo({ top: 0 });
  if (name === "contact") { renderAdminContact(); startChat(); } else { stopChat(); }

  if (name === "dashboard") loadDashboard();
  if (name === "venues") loadVenues();
  if (name === "reservation") loadVenues();
  if (name === "myReservations" || name === "completed") loadReservations();
  if (name === "calendar") loadCalendar();
  if (name === "notifications") loadNotifications();
  if (name === "profile") loadProfile();
}

function openSidebar() {
  $("sidebar").classList.add("open");
  $("sidebarOverlay").classList.add("show");
}

function closeSidebar() {
  $("sidebar").classList.remove("open");
  $("sidebarOverlay").classList.remove("show");
}

/* ---------- dashboard ---------- */

async function loadDashboard() {
  const last = cached("userGetDashboard");
  if (last) showDashboardData(last);
  try {
    showDashboardData(await api("userGetDashboard"));
  } catch (err) { /* toast shown */ }
}

function showDashboardData(dash) {
    const s = dash.stats || {};
    $("totalReservations").textContent = s.totalReservations ?? 0;
    $("pendingReservations").textContent = s.pendingReservations ?? 0;
    $("approvedReservations").textContent = s.approvedReservations ?? 0;
    $("rejectedReservations").textContent = s.rejectedReservations ?? 0;

    const recent = (dash.recentReservations || []).slice(0, 5);
    $("recentReservationsBody").innerHTML = recent.length
      ? recent.map(r => `
        <tr>
          <td>${esc(r.eventTitle)}</td>
          <td>${esc(r.venueName)}</td>
          <td>${esc(formatDate(r.eventDate))}</td>
          <td>${badge(r.status)}</td>
        </tr>`).join("")
      : `<tr><td colspan="4" class="empty-cell">No reservations yet.</td></tr>`;

    const reminders = [];
    (dash.upcomingReservations || []).forEach(r =>
      reminders.push(`<div class="notification-item"><div><strong>Upcoming: ${esc(r.eventTitle)}</strong>
        <p>${esc(r.venueName)} — ${esc(formatDate(r.eventDate))}, ${esc(formatTime(r.startTime))}</p></div></div>`));
    if (dash.unreadNotifications) {
      reminders.push(`<div class="notification-item unread"><div><strong>You have ${dash.unreadNotifications} unread notification(s)</strong></div></div>`);
    }
    $("dashboardReminders").innerHTML = reminders.length
      ? reminders.join("")
      : `<div class="empty-state"><i data-lucide="bell-ring"></i><p>No reminders at the moment.</p></div>`;
    refreshIcons();
    updateBadge(dash.unreadNotifications || 0);
}

/* ---------- venues ---------- */

async function loadVenues(background) {
  if (venues.length && !background) { renderVenues(); populateVenueSelect(); }
  try {
    const result = await api("userGetVenues");
    venues = result.venues || [];
    renderVenues();
    populateVenueSelect();
  } catch (err) {
    if (!venues.length) $("venueGrid").innerHTML = `<div class="empty-state"><p>Unable to load venues.</p></div>`;
  }
}

function renderVenues() {
  const q = val("venueSearch").toLowerCase();
  const type = val("venueTypeFilter").toLowerCase();

  const list = venues.filter(v => {
    const text = `${v.venueName} ${v.description} ${v.facilities} ${v.location}`.toLowerCase();
    return (!q || v.venueName.toLowerCase().includes(q)) && (!type || text.includes(type));
  });

  if (!list.length) {
    $("venueGrid").innerHTML = `<div class="empty-state"><i data-lucide="building-2"></i><p>No venues found.</p></div>`;
    return refreshIcons();
  }

  $("venueGrid").innerHTML = list.map(v => `
    <div class="venue-card">
      ${v.imageUrl
        ? `<img class="venue-image" src="${esc(v.imageUrl)}" alt="${esc(v.venueName)}" loading="lazy" decoding="async">`
        : `<div class="venue-image-placeholder"><i data-lucide="building-2"></i></div>`}
      <div class="venue-details">
        <h3>${esc(v.venueName)}</h3>
        <p>${esc(v.description || "No description available.")}</p>
        <div class="venue-meta">
          <span><i data-lucide="map-pin"></i>${esc(v.location)}</span>
          <span><i data-lucide="users"></i>Capacity: ${esc(v.capacity)}</span>
        </div>
        <button type="button" class="btn-primary" data-reserve-venue="${esc(v.venueId)}">Reserve This Venue</button>
      </div>
    </div>`).join("");
  refreshIcons();
}

function populateVenueSelect() {
  const select = $("reservationVenue");
  const current = select.value || (readDraft().reservationVenue || "");
  select.innerHTML = `<option value="">Select venue</option>` +
    venues.map(v => `<option value="${esc(v.venueId)}">${esc(v.venueName)} (Capacity ${esc(v.capacity)})</option>`).join("");
  if (current) select.value = current;
  updateVenueSuggestion();
}

/* ---------- venue suggestion (capacity check) ----------
   When the expected participants are more than the selected venue can
   hold, suggest available venues that fit. Venues already approved for
   the chosen date and time are left out when that information is known. */

function selectedVenue() {
  return venues.find(v => String(v.venueId) === String(val("reservationVenue")));
}

function venueIsTaken(v) {
  const date = val("eventDate"), start = val("startTime"), end = val("endTime");
  if (!date || !start || !end) return false;
  return calendarEvents.some(c =>
    String(c.status).toLowerCase() === "approved" &&
    String(c.venueId) === String(v.venueId) &&
    String(c.eventDate) === date &&
    start < String(c.endTime) && end > String(c.startTime));
}

function updateVenueSuggestion() {
  const box = $("venueSuggestion");
  if (!box) return;

  const people = Number(val("expectedAttendees"));
  const chosen = selectedVenue();

  if (!people || people < 1 || !chosen || Number(chosen.capacity) >= people) {
    box.classList.add("hidden");
    box.innerHTML = "";
    return;
  }

  const fits = venues
    .filter(v => Number(v.capacity) >= people && !venueIsTaken(v))
    .sort((a, b) => Number(a.capacity) - Number(b.capacity))
    .slice(0, 5);

  let html = `<p class="suggest-warning"><strong>${esc(chosen.venueName)}</strong> holds only ${esc(chosen.capacity)} people, but you expect ${esc(people)} participants.</p>`;

  if (fits.length) {
    html += `<p class="suggest-title">Suggested venues that fit:</p><div class="suggest-list">` +
      fits.map(v => `
        <button type="button" class="suggest-item" data-suggest-venue="${esc(v.venueId)}">
          <span><strong>${esc(v.venueName)}</strong><small>${esc(v.location || "")}</small></span>
          <span class="suggest-cap">Capacity ${esc(v.capacity)}</span>
        </button>`).join("") + `</div>`;
  } else {
    const biggest = Math.max(0, ...venues.map(v => Number(v.capacity) || 0));
    html += `<p class="suggest-title">No available venue can hold ${esc(people)} participants${biggest ? ` (the largest venue holds ${esc(biggest)})` : ""}. Please reduce the number of participants or contact the administrator.</p>`;
  }

  box.innerHTML = html;
  box.classList.remove("hidden");
}

/* ---------- reservation form draft ----------
   What the user types is saved in this browser, so an accidental
   refresh does not wipe the form. It is cleared after a successful
   submit, on Clear/Reset, and on logout. */

const DRAFT_FIELDS = [
  "eventTitle", "eventType", "expectedAttendees", "eventDescription",
  "reservationVenue", "eventDate", "setupDate", "startTime", "endTime",
  "venueSetup", "eventContactPerson", "eventContactNumber", "reservationRemarks"
];

function draftKey() {
  const id = session && session.user && session.user.userId;
  return id ? "eventVenueReservationDraft_" + id : null;
}

function readDraft() {
  const key = draftKey();
  if (!key) return {};
  try { return JSON.parse(localStorage.getItem(key)) || {}; } catch (e) { return {}; }
}

function saveDraft() {
  const key = draftKey();
  if (!key) return;
  const draft = {};
  DRAFT_FIELDS.forEach(id => { if ($(id)) draft[id] = $(id).value; });
  try { localStorage.setItem(key, JSON.stringify(draft)); } catch (e) { /* storage full or blocked */ }
}

function clearDraft() {
  const key = draftKey();
  if (key) { try { localStorage.removeItem(key); } catch (e) { /* ignore */ } }
}

function restoreDraft() {
  const draft = readDraft();
  DRAFT_FIELDS.forEach(id => {
    if ($(id) && draft[id] !== undefined && draft[id] !== "") $(id).value = draft[id];
  });
}

/* ---------- reservation form ---------- */

async function handleReservation(e) {
  e.preventDefault();
  const form = e.target;

  if (val("startTime") >= val("endTime")) {
    return showToast("End time must be later than start time.", "error");
  }

  const picked = selectedVenue();
  if (picked && Number(picked.capacity) > 0 && Number(val("expectedAttendees")) > Number(picked.capacity)) {
    updateVenueSuggestion();
    $("venueSuggestion").scrollIntoView({ behavior: "smooth", block: "center" });
    return showToast("This venue is too small for your participants. Please choose one of the suggested venues.", "error");
  }

  setButtonBusy(form, true);
  try {
    // Block double booking: check the latest bookings before submitting.
    const cal = await api("userGetCalendar");
    calendarEvents = cal.reservations || [];
    // Only APPROVED bookings block a slot; pending requests may overlap
    // and the admin decides which one is approved.
    const clash = calendarEvents.find(c =>
      String(c.status).toLowerCase() === "approved" &&
      String(c.venueId) === String(val("reservationVenue")) &&
      String(c.eventDate) === String(val("eventDate")) &&
      val("startTime") < String(c.endTime) &&
      val("endTime") > String(c.startTime));
    if (clash) {
      showToast(`This venue is already booked on ${formatDate(clash.eventDate)}, ${formatTimeRange(clash.startTime, clash.endTime)}. Please choose another time or venue.`, "error");
      setButtonBusy(form, false);
      return;
    }

    const result = await api("userCreateReservation", {
      eventTitle: val("eventTitle"),
      eventType: val("eventType"),
      expectedAttendees: val("expectedAttendees"),
      eventDescription: val("eventDescription"),
      reservationVenue: val("reservationVenue"),
      eventDate: val("eventDate"),
      setupDate: val("setupDate"),
      startTime: val("startTime"),
      endTime: val("endTime"),
      venueSetup: val("venueSetup"),
      eventContactPerson: val("eventContactPerson"),
      eventContactNumber: val("eventContactNumber"),
      reservationRemarks: val("reservationRemarks")
    });
    showToast(result.message || "Reservation submitted.");
    form.reset();
    clearDraft();
    showPage("myReservations");
  } catch (err) { /* toast shown */ }
  setButtonBusy(form, false);
}

/* ---------- my reservations ---------- */

async function loadReservations() {
  if (reservations.length) renderReservations();
  try {
    const result = await api("userGetReservations");
    reservations = result.reservations || [];
    renderReservations();
  } catch (err) {
    $("myReservationsBody").innerHTML = `<tr><td colspan="7" class="empty-cell">Unable to load reservations.</td></tr>`;
  }
}

// "Queue #2 of 3" for a Pending request that shares its slot with others.
function queueLabel(r) {
  if (String(r.status) !== "Pending" || Number(r.queueTotal) < 2) return "";
  const first = Number(r.queuePosition) === 1;
  return `<br><small class="queue-note${first ? " first" : ""}">${first ? "First in queue" : "Queue #" + esc(r.queuePosition)} of ${esc(r.queueTotal)}</small>`;
}

// An approved reservation whose end time has passed counts as Completed.
function isCompleted(r) {
  if (String(r.status) !== "Approved") return false;
  const date = String(r.eventDate).substring(0, 10);
  const now = new Date();
  const today = localDateString(now);
  if (date < today) return true;
  const hhmm = String(now.getHours()).padStart(2, "0") + ":" + String(now.getMinutes()).padStart(2, "0");
  return date === today && !!r.endTime && String(r.endTime) <= hhmm;
}

function renderCompleted() {
  const body = $("completedBody");
  if (!body) return;

  const q = val("completedSearch").toLowerCase();

  const list = reservations
    .filter(r => isCompleted(r) && !r.isArchived &&
      (!q || `${r.eventTitle} ${r.venueName}`.toLowerCase().includes(q)))
    .sort((a, b) => String(b.eventDate).localeCompare(String(a.eventDate)));

  body.innerHTML = list.length
    ? list.map(r => `
        <tr>
          <td>${esc(r.eventTitle)}</td>
          <td>${esc(r.venueName)}</td>
          <td>${esc(formatDate(r.eventDate))}</td>
          <td class="time-cell"><strong>${esc(formatTimeRange(r.startTime, r.endTime))}</strong></td>
          <td>${esc(r.expectedAttendees)}</td>
          <td>${badge("Completed")}</td>
          <td>
            <button type="button" class="btn-outline" data-view-reservation="${esc(r.reservationId)}">View</button>
            ${certificateButton(r)}
            <button type="button" class="btn-outline" data-archive-reservation="${esc(r.reservationId)}" data-archive-value="true">Archive</button>
          </td>
        </tr>`).join("")
    : `<tr><td colspan="7" class="empty-cell">No completed events yet.</td></tr>`;
}

function renderReservations() {
  renderCompleted();

  const q = val("reservationSearch").toLowerCase();
  const status = val("reservationStatusFilter");

  const viewingArchive = status === "Archived";

  const list = reservations.filter(r =>
    (!q || `${r.eventTitle} ${r.venueName}`.toLowerCase().includes(q)) &&
    (viewingArchive ? r.isArchived : (!r.isArchived && (
      !status ||
      (status === "Completed" ? isCompleted(r) : (r.status === status && !isCompleted(r)))
    ))));

  $("myReservationsBody").innerHTML = list.length
    ? list.map(r => {
        const canCancel = ["Pending", "Approved"].includes(r.status) && r.cancellationStatus !== "Pending" && !isCompleted(r);
        return `
        <tr>
          <td>${esc(r.eventTitle)}</td>
          <td>${esc(r.venueName)}</td>
          <td>${esc(formatDate(r.eventDate))}</td>
          <td class="time-cell">
            <strong>${esc(formatTimeRange(r.startTime, r.endTime))}</strong>
            ${formatDuration(r.startTime, r.endTime) ? `<br><small>${esc(formatDuration(r.startTime, r.endTime))}</small>` : ""}
          </td>
          <td>${esc(String(r.createdAt || "").substring(0, 10))}</td>
          <td>${badge(isCompleted(r) ? "Completed" : r.status)}${r.cancellationStatus === "Pending" ? "<br><small>Cancellation pending</small>" : ""}${queueLabel(r)}</td>
          <td>
            <button type="button" class="btn-outline" data-view-reservation="${esc(r.reservationId)}">View</button>
            ${certificateButton(r)}
            ${canCancel ? `<button type="button" class="btn-danger" data-cancel-reservation="${esc(r.reservationId)}">Cancel</button>` : ""}
            ${r.isArchived
              ? `<button type="button" class="btn-outline" data-archive-reservation="${esc(r.reservationId)}" data-archive-value="false">Unarchive</button>`
              : (canArchiveReservation(r) ? `<button type="button" class="btn-outline" data-archive-reservation="${esc(r.reservationId)}" data-archive-value="true">Archive</button>` : "")}
          </td>
        </tr>`;
      }).join("")
    : `<tr><td colspan="7" class="empty-cell">No reservations found.</td></tr>`;
}

/* ---------- archive finished reservations ---------- */

// Finished = approved and already held, or rejected / cancelled.
function canArchiveReservation(r) {
  const todayStr = new Date().toISOString().substring(0, 10);
  return (r.status === "Approved" && String(r.eventDate) < todayStr) ||
    r.status === "Rejected" || r.status === "Cancelled";
}

async function archiveReservation(id, archived) {
  try {
    const result = await api("userArchiveReservation", { reservationId: id, archived });
    const item = reservations.find(x => x.reservationId === id);
    if (item) item.isArchived = archived;
    renderReservations();
    showToast(result.message || (archived ? "Reservation archived." : "Reservation restored."));
  } catch (err) { /* toast shown */ }
}

/* ---------- certificate (shown after the admin approves) ---------- */

function certificateNumber(r) {
  return r.certificateNo || "CERT-" + String(r.reservationId || "").replace(/^[A-Za-z]+-/, "");
}

function certificateButton(r) {
  return r.status === "Approved"
    ? `<button type="button" class="btn-primary btn-small" data-certificate="${esc(r.reservationId)}">Approval Letter</button>`
    : "";
}

function viewCertificate(id) {
  const r = reservations.find(x => x.reservationId === id);
  if (!r || r.status !== "Approved") return;

  const duration = formatDuration(r.startTime, r.endTime);
  const approvedOn = formatDate(String(r.approvedAt || r.updatedAt || "").substring(0, 10));
  const who = [r.userType, r.organization].filter(Boolean).join(" - ");

  const name = r.requesterName || (session && session.user && session.user.fullName) || "";
  const todayStr = formatDate(new Date().toISOString().substring(0, 10));

  currentCertificateId = r.reservationId;

  $("certificateContent").innerHTML = `
    <div class="certificate approval-letter">
      <div class="letter-head">
        <h1>University Event Venue Reservation System</h1>
        <p>Office of the Venue Administrator</p>
      </div>

      <div class="letter-meta">
        <p><strong>Date:</strong> ${esc(approvedOn || todayStr)}</p>
        <p><strong>Reference No.:</strong> ${esc(r.reservationId)}</p>
      </div>

      <p class="letter-to"><strong>${esc(name)}</strong>${who ? `<br>${esc(who)}` : ""}</p>

      <p class="letter-subject"><strong>RE: APPROVAL OF VENUE RESERVATION - ${esc(r.eventTitle)}</strong></p>

      <p>Dear ${esc(name)},</p>

      <p>Greetings!</p>

      <p>We are pleased to inform you that your request to reserve a venue for the event
      <strong>${esc(r.eventTitle)}</strong> has been <strong>APPROVED</strong>. The details of your reservation are as follows:</p>

      <table class="letter-table">
        <tr><th>Venue</th><td>${esc(r.venueName)}</td></tr>
        <tr><th>Date</th><td>${esc(formatDate(r.eventDate))}</td></tr>
        <tr><th>Time</th><td>${esc(formatTimeRange(r.startTime, r.endTime))}${duration ? ` (${esc(duration)})` : ""}</td></tr>
        <tr><th>Participants</th><td>${esc(r.expectedAttendees || "-")}</td></tr>
      </table>

      ${r.adminRemarks ? `<p><strong>Remarks:</strong> ${esc(r.adminRemarks)}</p>` : ""}

      <p>This approval is valid only for the venue, date and time stated above. Please present this letter to the venue staff
      on the day of your event and take good care of the facilities.</p>

      <p>Thank you.</p>

      <p class="letter-close">Respectfully yours,</p>
      <div class="letter-sign">
        <span class="letter-sign-name">${esc(r.approvedBy || "System Administrator")}</span>
        <span class="letter-sign-title">Venue Administrator</span>
      </div>
    </div>`;

  // Keep the modal directly under <body> so printing only shows the certificate.
  if ($("certificateModal").parentElement !== document.body) {
    document.body.appendChild($("certificateModal"));
  }

  closeModal("reservationDetailsModal");
  openModal("certificateModal");
  refreshIcons();
}

let currentCertificateId = "";

async function emailCertificate() {
  if (!currentCertificateId) return;
  const button = $("emailCertificateBtn");
  button.disabled = true;
  try {
    const result = await api("userEmailApprovalLetter", { reservationId: currentCertificateId });
    showToast(result.message || "The approval letter was sent to your email.", "success");
  } catch (err) { /* toast shown */ }
  button.disabled = false;
}

function printCertificate() {
  document.body.classList.add("printing-certificate");
  const done = () => {
    document.body.classList.remove("printing-certificate");
    window.removeEventListener("afterprint", done);
  };
  window.addEventListener("afterprint", done);
  window.print();
}

function setDetailsActions(r) {
  $("reservationDetailsActions").innerHTML =
    (r && r.status === "Approved" ? certificateButton(r) : "") +
    `<button type="button" class="btn-outline" data-close-modal="reservationDetailsModal">Close</button>`;
}

function openModal(id) { $(id).classList.remove("hidden"); }
function closeModal(id) { $(id).classList.add("hidden"); }

function viewReservation(id) {
  const r = reservations.find(x => x.reservationId === id);
  if (!r) return;
  const row = (label, value) => `<p><strong>${label}:</strong> ${esc(value || "—")}</p>`;
  $("reservationDetailsContent").innerHTML =
    row("Event", r.eventTitle) + row("Type", r.eventType) + row("Description", r.eventDescription) +
    row("Venue", r.venueName) + row("Date", formatDate(r.eventDate)) +
    row("Setup Date", formatDate(r.setupDate)) +
    row("Time", `${formatTimeRange(r.startTime, r.endTime)}${formatDuration(r.startTime, r.endTime) ? " (" + formatDuration(r.startTime, r.endTime) + ")" : ""}`) +
    row("Participants", r.expectedAttendees) + row("Venue Setup", r.venueSetup) +
    row("Contact Person", r.contactPerson) + row("Contact Number", r.contactNumber) +
    row("Your Remarks", r.userRemarks) + row("Admin Remarks", r.adminRemarks) +
    `<p><strong>Status:</strong> ${badge(r.status)}</p>` +
    (r.cancellationStatus ? row("Cancellation", `${statusLabel(r.cancellationStatus)} — ${r.cancellationReason}`) : "");
  setDetailsActions(r);
  openModal("reservationDetailsModal");
}

function askCancel(id) {
  const r = reservations.find(x => x.reservationId === id);
  if (!r) return;
  reservationToCancel = id;
  $("cancelReservationMessage").innerHTML =
    `Request cancellation of <strong>${esc(r.eventTitle)}</strong>? The admin will review your request.
     <textarea id="cancelReason" rows="3" style="width:100%;margin-top:10px" placeholder="Reason for cancellation (required)"></textarea>`;
  openModal("cancelReservationModal");
}

async function confirmCancel() {
  const reason = val("cancelReason");
  if (!reason) return showToast("Please enter a reason for cancellation.", "error");
  try {
    const result = await api("userCancelReservation", { reservationId: reservationToCancel, reason });
    showToast(result.message);
    closeModal("cancelReservationModal");
    loadReservations();
  } catch (err) { /* toast shown */ }
}

/* ---------- calendar ---------- */

async function loadCalendar() {
  if (calendarEvents.length) renderCalendar();
  try {
    const result = await api("userGetCalendar");
    calendarEvents = result.reservations || [];
  } catch (err) { /* toast shown */ }
  renderCalendar();
}

/* ---------- live chat with the administrator ---------- */

let chatSignature = "";
let chatTimer = null;
let messageBadgeTimer = null;
let lastUnread = 0;

function chatTime(createdAt) {
  const s = String(createdAt || "");
  return formatTime(s.substring(11, 16));
}

function renderChat(list) {
  const box = $("chatMessages");
  if (!box) return;

  const last = list[list.length - 1];
  const lastOwn = [...list].reverse().find(m => m.senderType === "User");
  const signature = list.length + ":" + (last ? last.messageId : "") + ":" + (lastOwn ? lastOwn.seen : "");

  if (signature === chatSignature) return;
  chatSignature = signature;

  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;

  if (!list.length) {
    box.innerHTML = `<p class="chat-empty">No messages yet. Write your question below and the administrator will reply here.</p>`;
    return;
  }

  let html = "";
  let day = "";

  list.forEach(m => {
    const d = String(m.createdAt).substring(0, 10);
    if (d !== day) {
      day = d;
      html += `<div class="chat-day">${esc(formatDate(d))}</div>`;
    }
    const mine = m.senderType === "User";
    html += `
      <div class="chat-row ${mine ? "mine" : "theirs"}">
        <div class="chat-bubble">
          ${mine ? "" : `<span class="chat-name">${esc(m.senderName || "Administrator")}</span>`}
          <span class="chat-text">${esc(m.message)}</span>
          <span class="chat-meta">${esc(chatTime(m.createdAt))}${mine && m === lastOwn && m.seen ? " &middot; Seen" : ""}</span>
        </div>
      </div>`;
  });

  box.innerHTML = html;

  if (nearBottom || list.length) box.scrollTop = box.scrollHeight;
}

async function loadChat() {
  try {
    const result = await api("userGetMessages", {}, { silent: true });
    renderChat(result.messages || []);
    if (result.unread > 0 && !$("page-contact").classList.contains("hidden")) {
      await api("userMarkMessagesRead", {}, { silent: true });
      setMessageBadge(0);
    }
  } catch (err) { /* keep the last messages on screen */ }
}

function startChat() {
  chatSignature = "";
  loadChat();
  clearInterval(chatTimer);
  chatTimer = setInterval(() => { if (!document.hidden) loadChat(); }, 6000);
}

function stopChat() {
  clearInterval(chatTimer);
  chatTimer = null;
}

function setMessageBadge(count) {
  const badge = $("messageBadge");
  if (!badge) return;
  badge.textContent = count;
  badge.classList.toggle("hidden", !count);
  lastUnread = count;
}

async function pollMessageBadge() {
  if (!session || document.hidden) return;
  // The open chat marks messages as read itself.
  if (!$("page-contact").classList.contains("hidden")) return;
  try {
    const result = await api("userMessageSummary", {}, { silent: true });
    if (result.unread > lastUnread) showToast("You have a new reply from the administrator.", "success");
    setMessageBadge(result.unread);
  } catch (err) { /* ignore */ }
}

function startMessagePolling() {
  clearInterval(messageBadgeTimer);
  pollMessageBadge();
  messageBadgeTimer = setInterval(pollMessageBadge, 20000);
}

function stopMessagePolling() {
  clearInterval(messageBadgeTimer);
  messageBadgeTimer = null;
  stopChat();
  setMessageBadge(0);
}

async function sendChatMessage(e) {
  e.preventDefault();
  const input = $("chatInput");
  const text = input.value.trim();
  if (!text) return;

  const button = $("chatSendBtn");
  button.disabled = true;

  try {
    await api("userSendMessage", { message: text });
    input.value = "";
    input.style.height = "";
    await loadChat();
  } catch (err) { /* toast shown */ }

  button.disabled = false;
  input.focus();
}

/* ---------- ongoing schedule ---------- */

function nowHHMM() {
  const n = new Date();
  return String(n.getHours()).padStart(2, "0") + ":" + String(n.getMinutes()).padStart(2, "0");
}

// Approved event that is happening right now.
function isOngoing(r) {
  const t = nowHHMM();
  return String(r.status).toLowerCase() === "approved" &&
    String(r.eventDate).substring(0, 10) === localDateString() &&
    String(r.startTime) <= t && t < String(r.endTime);
}

function renderTodayPanel() {
  const panel = $("todayPanel");
  if (!panel) return;

  const t = nowHHMM();
  const today = localDateString();

  const items = calendarEvents
    .filter(r => String(r.status).toLowerCase() === "approved" && String(r.eventDate).substring(0, 10) === today)
    .sort((a, b) => String(a.startTime).localeCompare(String(b.startTime)));

  const phase = r => isOngoing(r) ? "ongoing" : (String(r.endTime) <= t ? "done" : "upcoming");
  const labels = { ongoing: "Ongoing now", upcoming: "Upcoming", done: "Finished" };
  const ongoingCount = items.filter(isOngoing).length;

  panel.innerHTML = `
    <div class="today-head">
      <h3><i data-lucide="radio"></i> Today's Schedule</h3>
      <span class="today-sub">${esc(formatDate(today))} &middot; ${ongoingCount ? ongoingCount + " ongoing now" : "nothing ongoing right now"}</span>
    </div>
    ${items.length ? `<div class="today-list">${items.map(r => `
      <div class="today-item ${phase(r)}" data-calendar-event="${esc(r.reservationId)}" role="button" tabindex="0">
        <span class="today-time">${esc(formatTime(r.startTime))} - ${esc(formatTime(r.endTime))}</span>
        <span class="today-info"><strong>${esc(r.eventTitle)}</strong><small>${esc(r.venueName)}${r.isMine ? " &middot; your reservation" : ""}</small></span>
        <span class="today-badge ${phase(r)}">${labels[phase(r)]}</span>
      </div>`).join("")}</div>`
    : `<p class="today-empty">No approved events are scheduled for today.</p>`}`;

  refreshIcons();
}

function renderCalendar() {
  renderTodayPanel();

  const year = calendarDate.getFullYear();
  const month = calendarDate.getMonth();
  $("calendarMonthYear").textContent =
    calendarDate.toLocaleDateString("en-US", { month: "long", year: "numeric" });

  const first = new Date(year, month, 1).getDay();
  const days = new Date(year, month + 1, 0).getDate();
  const todayStr = localDateString();

  let html = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
    .map(d => `<div class="calendar-day-heading">${d}</div>`).join("");

  for (let i = 0; i < first; i++) html += `<div class="calendar-day muted-day"></div>`;

  for (let d = 1; d <= days; d++) {
    const dateStr = `${year}-${String(month + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const events = calendarEvents
      .filter(r => String(r.eventDate).substring(0, 10) === dateStr)
      .sort((a, b) => String(a.startTime).localeCompare(String(b.startTime)));

    html += `<div class="calendar-day${dateStr === todayStr ? " today" : ""}">
      <span class="calendar-date">${d}</span>
      ${events.map(r => `<div class="calendar-event ${isCompleted(r) ? "completed" : esc(String(r.status).toLowerCase())}${r.isMine ? " mine" : ""}${isOngoing(r) ? " ongoing" : ""}"
          data-calendar-event="${esc(r.reservationId)}" role="button" tabindex="0"
          title="${esc(r.eventTitle)} | ${esc(r.venueName)} | ${esc(formatTimeRange(r.startTime, r.endTime))} | ${esc(isCompleted(r) ? "Completed" : statusLabel(r.status))}">
          <span class="ev-time">${esc(formatTime(r.startTime))} - ${esc(formatTime(r.endTime))}</span>
          <span class="ev-title">${esc(r.eventTitle)}</span>
          <span class="ev-venue">${esc(r.venueName)}</span>
        </div>`).join("")}
    </div>`;
  }
  $("calendarGrid").innerHTML = html;
}

function viewCalendarEvent(id) {
  const r = calendarEvents.find(x => x.reservationId === id);
  if (!r) return;
  const row = (label, value) => `<p><strong>${label}:</strong> ${esc(value || "—")}</p>`;
  const duration = formatDuration(r.startTime, r.endTime);
  $("reservationDetailsContent").innerHTML =
    row("Event", r.eventTitle) + row("Venue", r.venueName) +
    row("Date", formatDate(r.eventDate)) +
    row("Time", formatTimeRange(r.startTime, r.endTime) + (duration ? ` (${duration})` : "")) +
    row("Reserved by", r.isMine ? "You" : (r.organization || r.requesterName)) +
    `<p><strong>Status:</strong> ${badge(r.status)}</p>`;
  setDetailsActions(null);
  openModal("reservationDetailsModal");
}

/* ---------- notifications ---------- */

function updateBadge(count) {
  const n = $("notificationBadge");
  n.textContent = count;
  n.classList.toggle("hidden", !count);
  $("mobileNotificationBadge").classList.toggle("hidden", !count);
  $("topNotificationBadge").classList.toggle("hidden", !count);
}

async function refreshBadge() {
  try {
    const result = await api("userGetNotifications", {}, { silent: true });
    notifications = result.notifications || [];
    updateBadge(notifications.filter(n => !n.isRead && !n.isArchived).length);
  } catch (e) { /* ignore */ }
}

let notificationView = "inbox";

function setNotificationView(view) {
  notificationView = view;
  document.querySelectorAll("[data-notif-view]").forEach(b =>
    b.classList.toggle("active", b.dataset.notifView === view));
  renderNotifications();
}

/* ---------- notification look (type icon, time, day groups) ---------- */

function notifKind(title) {
  const t = String(title || "").toLowerCase();
  if (/disapprov|reject/.test(t)) return { cls: "bad", icon: "x-circle" };
  if (/approved|verified|reopened/.test(t)) return { cls: "good", icon: "check-circle" };
  if (/cancel/.test(t)) return { cls: "muted", icon: "ban" };
  if (/request|awaiting|waiting|queue|new /.test(t)) return { cls: "warn", icon: "clock" };
  if (/message|reply/.test(t)) return { cls: "info", icon: "message-circle" };
  if (/account|status|portal/.test(t)) return { cls: "info", icon: "shield-check" };
  return { cls: "info", icon: "bell" };
}

// { label: "5 min ago" | "2:30 PM" | "Dec 10, 2:30 PM", day: "yyyy-mm-dd" }
function notifWhen(createdAt) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(createdAt || ""));
  if (!m) return { label: String(createdAt || ""), day: "" };

  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  const minutes = Math.floor((Date.now() - d.getTime()) / 60000);
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const day = m[1] + "-" + m[2] + "-" + m[3];
  const sameDay = d.toDateString() === new Date().toDateString();

  let label;
  if (minutes < 1) label = "Just now";
  else if (minutes < 60) label = minutes + " min ago";
  else if (sameDay) label = time;
  else label = d.toLocaleDateString("en-US", { month: "short", day: "numeric" }) + ", " + time;

  return { label, day };
}

function notifDayLabel(day) {
  if (!day) return "Earlier";
  const now = new Date();
  const pad = n => String(n).padStart(2, "0");
  const key = dt => dt.getFullYear() + "-" + pad(dt.getMonth() + 1) + "-" + pad(dt.getDate());
  const yesterday = new Date(now.getTime() - 86400000);
  if (day === key(now)) return "Today";
  if (day === key(yesterday)) return "Yesterday";
  return formatDate(day);
}

function renderNotifications() {
  const archived = notificationView === "archived";
  const unreadOnly = (window.notifFilter || "all") === "unread";

  const all = notifications.filter(n => !!n.isArchived === archived);
  const list = unreadOnly ? all.filter(n => !n.isRead) : all;
  const unreadCount = all.filter(n => !n.isRead).length;

  if (!list.length) {
    $("notificationList").innerHTML = `
      <div class="empty-state notif-empty">
        <span class="notif-empty-icon"><i data-lucide="${archived ? "archive" : "bell-off"}"></i></span>
        <strong>${archived ? "No archived notifications" : unreadOnly ? "You are all caught up" : "No notifications yet"}</strong>
        <p>${archived ? "Notifications you archive are kept here." : unreadOnly ? "There is nothing unread right now." : "Updates about your reservations will show up here."}</p>
      </div>`;
    refreshIcons();
    return;
  }

  let html = `<div class="notif-summary">${unreadCount ? `<strong>${unreadCount} unread</strong> &middot; ` : ""}${all.length} ${archived ? "archived" : "total"}</div>`;
  let day = null;

  list.forEach(n => {
    const kind = notifKind(n.title);
    const when = notifWhen(n.createdAt);

    if (when.day !== day) {
      day = when.day;
      html += `<div class="notif-day">${esc(notifDayLabel(day))}</div>`;
    }

    html += `
      <div class="notif-card kind-${kind.cls}${n.isRead ? "" : " unread"}" data-notification="${esc(n.notificationId)}">
        <span class="notif-icon"><i data-lucide="${kind.icon}"></i></span>
        <div class="notif-body">
          <div class="notif-top">
            <strong>${esc(n.title)}</strong>
            ${n.isRead ? "" : `<span class="notif-dot" title="Unread"></span>`}
            <span class="notif-time">${esc(when.label)}</span>
          </div>
          <p>${esc(n.message)}</p>
        </div>
        <div class="notif-actions">
          ${archived
            ? `<button type="button" class="notif-btn" data-notif-restore="${esc(n.notificationId)}" title="Restore" aria-label="Restore"><i data-lucide="rotate-ccw"></i></button>`
            : `<button type="button" class="notif-btn" data-notif-archive="${esc(n.notificationId)}" title="Archive" aria-label="Archive"><i data-lucide="archive"></i></button>`}
          <button type="button" class="notif-btn danger" data-notif-delete="${esc(n.notificationId)}" title="Delete" aria-label="Delete"><i data-lucide="trash-2"></i></button>
        </div>
      </div>`;
  });

  $("notificationList").innerHTML = html;
  refreshIcons();
}

async function loadNotifications() {
  if (notifications.length) renderNotifications();
  try {
    const result = await api("userGetNotifications");
    notifications = result.notifications || [];
    updateBadge(notifications.filter(n => !n.isRead && !n.isArchived).length);
    renderNotifications();
  } catch (err) { /* toast shown */ }
}

// Change the list on screen at once, then tell the server.
async function notificationAction(action, id, change, okMessage) {
  const before = notifications;
  notifications = change(notifications);
  updateBadge(notifications.filter(n => !n.isRead && !n.isArchived).length);
  renderNotifications();
  try {
    const result = await api(action, id ? { notificationId: id } : {}, { silent: true });
    if (okMessage) showToast(result.message || okMessage);
  } catch (e) {
    notifications = before;
    updateBadge(notifications.filter(n => !n.isRead && !n.isArchived).length);
    renderNotifications();
    showToast("That did not work. Please try again.", "error");
  }
}

function markNotificationRead(id) {
  const n = notifications.find(x => x.notificationId === id);
  if (!n || n.isRead) return;
  return notificationAction("userMarkNotificationRead", id,
    list => list.map(x => x.notificationId === id ? { ...x, isRead: true } : x), "");
}

function archiveNotification(id, archive) {
  return notificationAction(
    archive ? "userArchiveNotification" : "userUnarchiveNotification", id,
    list => list.map(x => x.notificationId === id
      ? { ...x, isArchived: archive, isRead: archive ? true : x.isRead } : x),
    archive ? "Notification archived." : "Notification restored.");
}

async function deleteNotification(id) {
  if (!(await uiConfirm("This notification will be permanently removed.",
    { title: "Delete notification?", confirmText: "Delete", danger: true }))) return;
  return notificationAction("userDeleteNotification", id,
    list => list.filter(x => x.notificationId !== id), "Notification deleted.");
}

function archiveReadNotifications() {
  return notificationAction("userArchiveReadNotifications", "",
    list => list.map(x => x.isRead ? { ...x, isArchived: true } : x),
    "Read notifications archived.");
}

async function markAllRead() {
  try {
    const result = await api("userMarkAllNotificationsRead");
    showToast(result.message);
    loadNotifications();
  } catch (err) { /* toast shown */ }
}

/* ---------- profile ---------- */

function loadProfile() {
  const u = session.user;
  pendingPhoto = undefined;
  updateUserInfo();
  $("profileName").value = `${u.firstName} ${u.lastName}`.trim();
  $("profileRole").value = u.userType || "";
  $("profileOrganization").value = u.organization || "";
  $("profileDepartment").value = u.department || "";
  // Same rule as sign-up: organization for presidents, department for the rest.
  const president = u.userType === "Student Organization President";
  $("profileOrganization").closest(".form-group").classList.toggle("hidden", !president);
  $("profileDepartment").closest(".form-group").classList.toggle("hidden", president);
  $("profileEmail").value = u.email || "";
  $("profileContact").value = u.contactNumber || "";
}

async function handleProfile(e) {
  e.preventDefault();
  const parts = val("profileName").split(/\s+/);
  const firstName = parts.shift() || "";
  const lastName = parts.join(" ") || firstName;
  try {
    const result = await api("userUpdateProfile", {
      firstName, lastName,
      email: val("profileEmail"),
      organization: session.user.userType === "Student Organization President" ? val("profileOrganization") : "",
      department: session.user.userType === "Student Organization President" ? "" : val("profileDepartment"),
      contactNumber: val("profileContact"),
      ...(pendingPhoto !== undefined ? { profilePhoto: pendingPhoto } : {})
    });
    session.user = result.user;
    pendingPhoto = undefined;
    saveSession(session);
    updateUserInfo();
    showToast(result.message);
  } catch (err) { /* toast shown */ }
}

/* ---------- start ---------- */

function init() {
  // Auth switches
  $("showForgot").addEventListener("click", () => showAuth("forgot"));
  $("showRegister").addEventListener("click", () => showAuth("register"));
  $("showLogin").addEventListener("click", () => showAuth("login"));
  $("backToLogin").addEventListener("click", () => showAuth("login"));
  $("regRole").addEventListener("change", toggleRegisterFields);
  toggleRegisterFields();

  // Forms
  $("userLoginForm").addEventListener("submit", handleLogin);
  $("userRegisterForm").addEventListener("submit", handleRegister);
  $("forgotPasswordForm").addEventListener("submit", handleForgot);
  $("resetPasswordForm").addEventListener("submit", handleResetPassword);
  $("reservationForm").addEventListener("submit", handleReservation);
  $("reservationForm").addEventListener("input", saveDraft);
  ["expectedAttendees", "reservationVenue", "eventDate", "startTime", "endTime"].forEach(id => {
    $(id).addEventListener("input", updateVenueSuggestion);
    $(id).addEventListener("change", updateVenueSuggestion);
  });
  $("venueSuggestion").addEventListener("click", e => {
    const item = e.target.closest("[data-suggest-venue]");
    if (!item) return;
    $("reservationVenue").value = item.dataset.suggestVenue;
    saveDraft();
    updateVenueSuggestion();
    showToast("Venue changed to " + selectedVenue().venueName + ".", "success");
  });
  $("reservationForm").addEventListener("change", saveDraft);
  $("reservationForm").addEventListener("reset", () => setTimeout(clearDraft, 0));
  $("profileForm").addEventListener("submit", handleProfile);
  $("profilePhotoBtn").addEventListener("click", () => $("profilePhotoInput").click());
  $("profilePhotoInput").addEventListener("change", handlePhotoPicked);
  $("profilePhotoRemove").addEventListener("click", removePhoto);

  // Sidebar / header
  $("menuToggle").addEventListener("click", openSidebar);
  $("sidebarOverlay").addEventListener("click", closeSidebar);
  $("logoutBtn").addEventListener("click", handleLogout);

  // Filters
  $("venueSearch").addEventListener("input", renderVenues);
  $("venueTypeFilter").addEventListener("change", renderVenues);
  $("reservationSearch").addEventListener("input", renderReservations);
  $("completedSearch").addEventListener("input", renderCompleted);

  // Live chat
  $("chatForm").addEventListener("submit", sendChatMessage);
  $("chatInput").addEventListener("keydown", e => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("chatForm").requestSubmit(); }
  });
  $("chatInput").addEventListener("input", e => {
    e.target.style.height = "auto";
    e.target.style.height = Math.min(e.target.scrollHeight, 120) + "px";
  });
  $("chatTopics").addEventListener("click", e => {
    const topic = e.target.closest("[data-chat-topic]");
    if (!topic) return;
    $("chatInput").value = topic.dataset.chatTopic;
    $("chatInput").focus();
  });
  $("chatFocusBtn").addEventListener("click", () => $("chatInput").focus());

  // Notice quickly when the admin closes (or reopens) the portal, without a refresh.
  setInterval(() => { if (!document.hidden) checkPortalStatus(); }, 30000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) checkPortalStatus(); });

  // Keep "ongoing" up to date while the calendar is open.
  setInterval(() => {
    const page = $("page-calendar");
    if (page && !page.classList.contains("hidden")) renderCalendar();
  }, 60000);
  $("reservationStatusFilter").addEventListener("change", renderReservations);

  // Calendar + notifications + cancel
  $("previousMonth").addEventListener("click", () => { calendarDate.setMonth(calendarDate.getMonth() - 1); renderCalendar(); });
  $("nextMonth").addEventListener("click", () => { calendarDate.setMonth(calendarDate.getMonth() + 1); renderCalendar(); });
  $("markAllRead").addEventListener("click", markAllRead);
  $("archiveReadBtn").addEventListener("click", archiveReadNotifications);
  document.querySelectorAll("[data-notif-view]").forEach(b =>
    b.addEventListener("click", () => setNotificationView(b.dataset.notifView)));
  $("confirmCancelReservation").addEventListener("click", confirmCancel);

  // Keyboard: Enter / Space opens a card that acts as a link (Need Assistance?).
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const card = e.target.closest && e.target.closest('[data-page][role="button"]');
    if (!card) return;
    e.preventDefault();
    showPage(card.dataset.page);
  });

  // One delegated click handler covers buttons that are created dynamically
  document.addEventListener("click", (e) => {
    const page = e.target.closest("[data-page]");
    if (page) return showPage(page.dataset.page);

    const close = e.target.closest("[data-close-modal]");
    if (close) return closeModal(close.dataset.closeModal);

    if (e.target.classList.contains("modal-backdrop")) return closeModal(e.target.id);

    const reserve = e.target.closest("[data-reserve-venue]");
    if (reserve) {
      showPage("reservation");
      setTimeout(() => { $("reservationVenue").value = reserve.dataset.reserveVenue; saveDraft(); }, 400);
      return;
    }

    const calEvent = e.target.closest("[data-calendar-event]");
    if (calEvent) { viewCalendarEvent(calEvent.dataset.calendarEvent); return; }
    const cert = e.target.closest("[data-certificate]");
    if (cert) return viewCertificate(cert.dataset.certificate);

    if (e.target.closest("#emailCertificateBtn")) return emailCertificate();

    const printBtn = e.target.closest("#printCertificateBtn");
    if (printBtn) return printCertificate();

    const view = e.target.closest("[data-view-reservation]");
    if (view) return viewReservation(view.dataset.viewReservation);

    const resArch = e.target.closest("[data-archive-reservation]");
    if (resArch) return archiveReservation(resArch.dataset.archiveReservation, resArch.dataset.archiveValue === "true");

    const cancel = e.target.closest("[data-cancel-reservation]");
    if (cancel) return askCancel(cancel.dataset.cancelReservation);

    const arch = e.target.closest("[data-notif-archive]");
    if (arch) return archiveNotification(arch.dataset.notifArchive, true);
    const rest = e.target.closest("[data-notif-restore]");
    if (rest) return archiveNotification(rest.dataset.notifRestore, false);
    const del = e.target.closest("[data-notif-delete]");
    if (del) return deleteNotification(del.dataset.notifDelete);

    const note = e.target.closest("[data-notification]");
    if (note) return markNotificationRead(note.dataset.notification);
  });

  // Min date on reservation form
  const todayStr = new Date().toISOString().substring(0, 10);
  // Requests must be made at least one day ahead: a pending request that
  // is not approved by the day before the event is disapproved automatically.
  const t = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const tomorrowStr = [t.getFullYear(), String(t.getMonth() + 1).padStart(2, "0"), String(t.getDate()).padStart(2, "0")].join("-");
  $("eventDate").min = tomorrowStr;
  $("setupDate").min = todayStr;

  $("currentYear").textContent = new Date().getFullYear();
  renderAdminContact();
  refreshIcons();

  if (loadSession()) showApp();
  else showAuth("login");
}

document.addEventListener("DOMContentLoaded", init);

/* =========================================================
   UI EXTRAS  (dark mode, show/hide password, confirm dialog)
   Self-contained: no other file is needed for these to work.
========================================================= */
(function () {
  "use strict";

  /* ---------- styles ---------- */
  var css = [
    ".ui-confirm-backdrop{position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(10,20,15,.55);backdrop-filter:blur(2px);animation:uiFade .15s ease}",
    ".ui-confirm-box{width:100%;max-width:400px;background:var(--white,#fff);color:var(--text,#202b25);border:1px solid var(--border,#e5ebe7);border-radius:16px;padding:26px 24px 22px;text-align:center;box-shadow:0 20px 60px rgba(0,0,0,.3);animation:uiPop .18s ease}",
    ".ui-confirm-icon{width:56px;height:56px;margin:0 auto 14px;display:grid;place-items:center;border-radius:50%;background:#fdecec;color:#d94343}",
    ".ui-confirm-icon.ok{background:var(--primary-light,var(--light,#e9f5ee));color:var(--primary,var(--green,#16784b))}",
    "[data-theme=dark] .ui-confirm-icon{background:#3d2222;color:#f08080}",
    "[data-theme=dark] .ui-confirm-icon.ok{background:#1d3a2d;color:#34b57a}",
    ".ui-confirm-box h3{font-size:18px;margin:0 0 6px}",
    ".ui-confirm-box p{font-size:14px;line-height:1.5;color:var(--muted,#7b8981);margin:0 0 22px}",
    ".ui-confirm-actions{display:flex;gap:10px}",
    ".ui-confirm-actions button{flex:1;height:44px;border-radius:10px;font-weight:700;font-size:14px;cursor:pointer;border:1px solid var(--border,#e5ebe7)}",
    ".ui-confirm-cancel{background:var(--white,#fff);color:var(--text,#202b25)}",
    ".ui-confirm-cancel:hover{background:rgba(127,127,127,.12)}",
    ".ui-confirm-ok{background:var(--primary,var(--green,#16784b));color:#fff;border-color:transparent!important}",
    ".ui-confirm-ok.danger{background:#d94343}",
    ".ui-confirm-ok:hover{filter:brightness(.92)}",
    "@keyframes uiFade{from{opacity:0}to{opacity:1}}",
    "@keyframes uiPop{from{opacity:0;transform:scale(.94)}to{opacity:1;transform:none}}"
  ].join("");
  var style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);

  /* ---------- dark mode ---------- */
  var THEME_KEY = "uvTheme";

  function currentTheme() {
    try {
      var s = localStorage.getItem(THEME_KEY);
      if (s === "dark" || s === "light") return s;
    } catch (e) {}
    return "light";
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "dark" ? "#0f1613" : "#16784B");
    document.querySelectorAll("[data-theme-toggle]").forEach(function (btn) {
      btn.setAttribute("aria-pressed", theme === "dark");
      btn.setAttribute("title", theme === "dark" ? "Switch to light mode" : "Switch to dark mode");
    });
  }

  applyTheme(currentTheme());

  document.addEventListener("click", function (e) {
    if (!e.target.closest("[data-theme-toggle]")) return;
    var next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    try { localStorage.setItem(THEME_KEY, next); } catch (err) {}
    applyTheme(next);
  });

  /* ---------- show / hide password (unlimited) ---------- */
  var EYE =
    '<svg class="eye-on" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>' +
    '<svg class="eye-off" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a17.6 17.6 0 0 1-2.17 3.19"/><path d="M6.61 6.61A17.3 17.3 0 0 0 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.39-1.61"/><path d="m2 2 20 20"/></svg>';

  function enhancePassword(input) {
    if (input.dataset.pwEnhanced) return;
    input.dataset.pwEnhanced = "1";

    var wrap = document.createElement("div");
    wrap.className = "password-wrap";
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);

    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "password-eye";
    btn.setAttribute("aria-label", "Show password");
    btn.setAttribute("title", "Show password");
    btn.innerHTML = EYE;
    wrap.appendChild(btn);
  }

  function enhanceAllPasswords() {
    document.querySelectorAll('input[type="password"]').forEach(enhancePassword);
  }

  document.addEventListener("click", function (e) {
    var btn = e.target.closest(".password-eye");
    if (!btn) return;
    var input = btn.parentNode.querySelector("input");
    if (!input) return;

    var show = input.type === "password";
    input.type = show ? "text" : "password";
    btn.classList.toggle("is-visible", show);
    btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
    btn.setAttribute("title", show ? "Hide password" : "Show password");
    input.focus();
  });

  document.addEventListener("reset", function (e) {
    setTimeout(function () {
      e.target.querySelectorAll(".password-eye.is-visible").forEach(function (btn) {
        var input = btn.parentNode.querySelector("input");
        if (input) input.type = "password";
        btn.classList.remove("is-visible");
      });
    }, 0);
  }, true);

  enhanceAllPasswords();

  /* ---------- confirm dialog (replaces the browser's confirm box) ---------- */
  var ICON_LOGOUT = '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></svg>';
  var ICON_ASK = '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3"/><path d="M12 17h.01"/></svg>';

  function esc(t) {
    var d = document.createElement("div");
    d.textContent = String(t == null ? "" : t);
    return d.innerHTML;
  }

  // uiConfirm("message", { title, confirmText, cancelText, danger, icon })
  // returns a Promise that resolves true (confirmed) or false (cancelled).
  window.uiConfirm = function (message, options) {
    options = options || {};

    return new Promise(function (resolve) {
      var backdrop = document.createElement("div");
      backdrop.className = "ui-confirm-backdrop";
      backdrop.innerHTML =
        '<div class="ui-confirm-box" role="alertdialog" aria-modal="true">' +
          '<div class="ui-confirm-icon' + (options.danger ? "" : " ok") + '">' +
            (options.icon === "logout" ? ICON_LOGOUT : ICON_ASK) +
          '</div>' +
          '<h3>' + esc(options.title || "Please confirm") + '</h3>' +
          '<p>' + esc(message) + '</p>' +
          '<div class="ui-confirm-actions">' +
            '<button type="button" class="ui-confirm-cancel">' + esc(options.cancelText || "Cancel") + '</button>' +
            '<button type="button" class="ui-confirm-ok' + (options.danger ? " danger" : "") + '">' + esc(options.confirmText || "Confirm") + '</button>' +
          '</div>' +
        '</div>';

      function close(result) {
        document.removeEventListener("keydown", onKey, true);
        backdrop.remove();
        resolve(result);
      }

      function onKey(e) {
        if (e.key === "Escape") { e.preventDefault(); close(false); }
        if (e.key === "Enter") { e.preventDefault(); close(true); }
      }

      backdrop.addEventListener("click", function (e) {
        if (e.target === backdrop) close(false);
      });
      backdrop.querySelector(".ui-confirm-cancel").addEventListener("click", function () { close(false); });
      backdrop.querySelector(".ui-confirm-ok").addEventListener("click", function () { close(true); });

      document.addEventListener("keydown", onKey, true);
      document.body.appendChild(backdrop);
      backdrop.querySelector(".ui-confirm-ok").focus();
    });
  };
})();

/* =========================================================
   KEEP FILTERS AFTER A REFRESH
   Search boxes, dropdown filters and date ranges are remembered in
   this browser, so a page refresh does not reset them.
========================================================= */

(function () {

    const KEY = "univenue_user_filters";

    const IDS = [
    "venueSearch",
    "venueTypeFilter",
    "reservationSearch",
    "reservationStatusFilter",
    "completedSearch"
    ];

    function read() {
        try { return JSON.parse(localStorage.getItem(KEY)) || {}; }
        catch (error) { return {}; }
    }

    function write(id, value) {
        try {
            const saved = read();
            saved[id] = value;
            localStorage.setItem(KEY, JSON.stringify(saved));
        } catch (error) { /* storage blocked: filters just will not be remembered */ }
    }

    function setup() {

        IDS.forEach(id => {

            const el = document.getElementById(id);

            if (!el) return;

            const saved = read()[id];

            if (saved !== undefined && saved !== "") el.value = saved;

            const save = () => write(id, el.value);

            el.addEventListener("input", save);
            el.addEventListener("change", save);

            // Dropdowns filled later from data (for example the venue list):
            // pick the saved option as soon as it exists.
            if (el.tagName === "SELECT") {

                new MutationObserver(() => {

                    const wanted = read()[id];

                    if (wanted && el.value === "" &&
                        Array.prototype.some.call(el.options, o => o.value === wanted)) {
                        el.value = wanted;
                        el.dispatchEvent(new Event("change"));
                    }

                }).observe(el, { childList: true });

            }

        });

    }

    window.clearSavedFilters = function () {
        try { localStorage.removeItem(KEY); } catch (error) { /* ignore */ }
    };

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", setup);
    } else {
        setup();
    }

})();


// All / Unread switch on the notifications page.
document.addEventListener("click", e => {
  const button = e.target.closest("[data-notif-filter]");
  if (!button) return;
  window.notifFilter = button.dataset.notifFilter;
  document.querySelectorAll("[data-notif-filter]").forEach(b => b.classList.toggle("active", b === button));
  renderNotifications();
});
