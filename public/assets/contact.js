(() => {
  "use strict";
  const form = document.getElementById("contactForm");
  if (!form) return;
  const status = document.getElementById("alertMessage");
  const button = document.getElementById("submitBtn");
  const endpoint = "https://us-west1-vvscodeweb-c0453.cloudfunctions.net/contactForm";
  const initialLabel = button.textContent;
  let busy = false;

  const show = (message, state, focus = false) => {
    status.hidden = false;
    status.textContent = message;
    status.dataset.state = state;
    if (focus) status.focus();
  };

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;
    status.hidden = true;
    const fields = ["name", "email", "subject", "message"];
    for (const key of fields) {
      const input = form.elements.namedItem(key);
      input.value = input.value.trim();
    }
    if (!form.reportValidity()) {
      show("Please complete all required fields with a valid email address.", "error");
      return;
    }
    const values = new FormData(form);
    const payload = Object.fromEntries([...fields, "hp"].map(key => [key, String(values.get(key) || "").trim()]));
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    busy = true;
    button.disabled = true;
    button.textContent = "Sending…";
    form.setAttribute("aria-busy", "true");
    show("Submitting your inquiry…", "pending");
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {"Content-Type":"application/json"},
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || result?.ok !== true) {
        if (response.status === 429) throw new Error("Too many submissions. Please wait a few minutes before trying again.");
        if (response.status === 400) throw new Error("Please check your details and try again.");
        throw new Error("We couldn't confirm receipt of your message. Please try again later or email info@vvscode.net.");
      }
      form.reset();
      show("Thank you. Your message has been received by vvsCode.", "success", true);
    } catch (error) {
      const message = error.name === "AbortError"
        ? "The request timed out before receipt could be confirmed. Your message is still here; please try again later."
        : error instanceof TypeError
          ? "We couldn't connect. Check your connection and try again. Your message is still here."
          : error.message;
      show(message, "error", true);
    } finally {
      clearTimeout(timeout);
      busy = false;
      button.disabled = false;
      button.textContent = initialLabel;
      form.removeAttribute("aria-busy");
    }
  });
})();
