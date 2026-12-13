// Arbiter splash: wait for the local service, then open the control panel.
const CONTROL_URL = "http://127.0.0.1:17373/";
const HEALTH_URL = "http://127.0.0.1:17373/health";
const MAX_ATTEMPTS = 20;

const status = document.getElementById("status");
const retry = document.getElementById("retry");
let attempts = 0;

async function probe() {
  attempts += 1;
  try {
    const response = await fetch(HEALTH_URL, {
      cache: "no-store",
      signal: AbortSignal.timeout(1500),
    });
    if (response.ok) {
      status.textContent = "Service ready. Opening the control panel...";
      window.location.replace(CONTROL_URL);
      return;
    }
  } catch {
    // Service is not up yet; keep retrying.
  }

  if (attempts >= MAX_ATTEMPTS) {
    status.textContent =
      "Could not reach the Arbiter service. It may be stopped or blocked by a firewall.";
    retry.hidden = false;
    return;
  }

  status.textContent = `Waiting for the Arbiter service... (${attempts}/${MAX_ATTEMPTS})`;
  window.setTimeout(probe, 750);
}

retry.addEventListener("click", () => {
  attempts = 0;
  retry.hidden = true;
  status.textContent = "Connecting to the local service...";
  probe();
});

probe();
