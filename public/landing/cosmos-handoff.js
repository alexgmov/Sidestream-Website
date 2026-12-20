// Cosmos uses the existing homepage handoff contract and server-owned delivery.
// Keep behavior aligned with index.html and tests/mobile-computer-link.test.mjs.
(() => {
    'use strict';
    const mobileDownloadForm = document.getElementById("mobile-download-handoff");
    const mobileDownloadEmailOption = document.getElementById("mobile-download-email-option");
    const mobileDownloadFields = document.getElementById("mobile-download-handoff-fields");
    const mobileDownloadInput = document.getElementById("mobile-download-email");
    const mobileDownloadSubmit = document.getElementById("mobile-download-submit");
    const mobileDownloadCopyLink = document.getElementById("mobile-download-copy-link");
    const mobileDownloadLinkFields = document.getElementById("mobile-download-link-fields");
    const mobileDownloadLink = document.getElementById("mobile-download-link");
    const mobileDownloadCopyReadyLink = document.getElementById("mobile-download-copy-ready-link");
    const mobileDownloadStatus = document.getElementById("mobile-download-status");
    const mobileDownloadMedia = window.matchMedia("(max-width: 900px)");
    const downloadEmailStorageKey = "sidestream.download.email";
    let mobileDownloadAttemptEmail = "";
    let mobileDownloadAttemptKey = "";

    function isValidDownloadEmail(email) {
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    }

    function getStoredDownloadEmail() {
      try {
        return window.localStorage.getItem(downloadEmailStorageKey) || "";
      } catch (error) {
        return "";
      }
    }

    function setStoredDownloadEmail(email) {
      try {
        window.localStorage.setItem(downloadEmailStorageKey, email);
      } catch (error) {
        // Email capture should not block a valid download in restricted browsers.
      }
    }

    function getMobileDownloadIdempotencyKey(email) {
      if (mobileDownloadAttemptEmail === email && mobileDownloadAttemptKey) {
        return mobileDownloadAttemptKey;
      }
      mobileDownloadAttemptEmail = email;
      if (window.crypto && typeof window.crypto.randomUUID === "function") {
        mobileDownloadAttemptKey = window.crypto.randomUUID();
      } else {
        mobileDownloadAttemptKey = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      }
      return mobileDownloadAttemptKey;
    }

    function getMobileDownloadCampaign() {
      const params = new URLSearchParams(window.location.search);
      const safeCampaignValue = (name) => {
        const value = (params.get(name) || "").trim().toLowerCase();
        return value.length <= 100 && /^[a-z0-9][a-z0-9._~-]*$/.test(value)
          ? value
          : undefined;
      };
      return {
        utmSource: safeCampaignValue("utm_source"),
        utmMedium: safeCampaignValue("utm_medium"),
        utmCampaign: safeCampaignValue("utm_campaign"),
        utmContent: safeCampaignValue("utm_content")
      };
    }

    if (mobileDownloadForm && mobileDownloadInput && mobileDownloadSubmit && mobileDownloadStatus) {
      mobileDownloadInput.value = getStoredDownloadEmail();
      if (mobileDownloadEmailOption && mobileDownloadFields) {
        mobileDownloadEmailOption.addEventListener("click", () => {
          mobileDownloadFields.hidden = false;
          mobileDownloadEmailOption.setAttribute("aria-expanded", "true");
          mobileDownloadEmailOption.hidden = true;
          mobileDownloadInput.focus();
        });
      }
      mobileDownloadForm.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        if (mobileDownloadSubmit.disabled) return;
        const email = mobileDownloadInput.value.trim().toLowerCase();

        mobileDownloadStatus.classList.remove("is-error", "is-success");
        if (!isValidDownloadEmail(email)) {
          mobileDownloadStatus.textContent = "Enter a valid email address.";
          mobileDownloadStatus.classList.add("is-error");
          mobileDownloadInput.focus();
          return;
        }

        mobileDownloadSubmit.disabled = true;
        mobileDownloadSubmit.textContent = "Sending...";
        mobileDownloadStatus.textContent = "Sending your Mac and Windows links...";
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), 10_000);

        try {
          const response = await fetch("/api/send-download-links", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": getMobileDownloadIdempotencyKey(email)
            },
            body: JSON.stringify({
              email,
              page: window.location.pathname,
              ...getMobileDownloadCampaign()
            }),
            signal: controller.signal
          });
          if (!response.ok) {
            const error = new Error("Download-link email returned " + response.status);
            error.status = response.status;
            throw error;
          }

          setStoredDownloadEmail(email);
          mobileDownloadInput.blur();
          mobileDownloadStatus.textContent = "Sent. Check your inbox on your computer.";
          mobileDownloadStatus.classList.add("is-success");
          mobileDownloadSubmit.textContent = "Sent";
        } catch (error) {
          console.warn("Sidestream download-link email failed", error);
          mobileDownloadStatus.textContent = error && error.status === 429
            ? "Too many requests. Try again in a few minutes."
            : "Could not send the email. Try again.";
          mobileDownloadStatus.classList.add("is-error");
          mobileDownloadSubmit.disabled = false;
          mobileDownloadSubmit.textContent = "Email it to me";
        } finally {
          window.clearTimeout(timeout);
        }
      });
      if (mobileDownloadCopyLink && mobileDownloadLinkFields && mobileDownloadLink && mobileDownloadCopyReadyLink) {
        let computerLink = "";
        let preparingComputerLink = false;
        const canShareComputerLink = typeof navigator.share === "function";
        const readyLabel = canShareComputerLink
          ? (/iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent) ? "AirDrop link to your computer" : "Share link")
          : "Copy link";

        function clearComputerLinkStatus() {
          mobileDownloadStatus.classList.remove("is-error", "is-success");
          mobileDownloadStatus.textContent = "";
        }

        function showComputerLinkFallback(show) {
          mobileDownloadLinkFields.hidden = !show;
          mobileDownloadCopyReadyLink.hidden = !canShareComputerLink;
          mobileDownloadCopyLink.setAttribute("aria-expanded", String(show));
        }

        async function copyComputerLink(button) {
          if (!computerLink || button.disabled) return;
          clearComputerLinkStatus();
          button.disabled = true;
          try {
            // Called directly by a tap, before any network request or other await.
            await navigator.clipboard.writeText(computerLink);
            button.textContent = "Secure link copied";
          } catch {
            showComputerLinkFallback(true);
            mobileDownloadLink.focus();
            mobileDownloadLink.select();
            mobileDownloadLink.setSelectionRange(0, computerLink.length);
            mobileDownloadStatus.textContent = "Touch and hold the link to copy it, then open it on your computer.";
            button.textContent = "Copy link";
          } finally {
            button.disabled = false;
          }
        }

        mobileDownloadCopyReadyLink.addEventListener("click", () => copyComputerLink(mobileDownloadCopyReadyLink));
        mobileDownloadCopyLink.addEventListener("click", async () => {
          if (mobileDownloadCopyLink.disabled) return;
          clearComputerLinkStatus();
          if (computerLink) {
            if (!canShareComputerLink) return copyComputerLink(mobileDownloadCopyLink);
            showComputerLinkFallback(false);
            mobileDownloadCopyLink.disabled = true;
            try {
              // The link is already prepared, so sharing retains this tap's activation.
              await navigator.share({
                title: "Download Sidestream",
                text: "Open this secure Sidestream download link on your computer.",
                url: computerLink
              });
              mobileDownloadCopyLink.textContent = "Link shared";
            } catch (error) {
              mobileDownloadCopyLink.textContent = readyLabel;
              if (!error || error.name !== "AbortError") {
                showComputerLinkFallback(true);
                mobileDownloadStatus.textContent = "Sharing isn't available in this browser. Copy the link below or enter your email.";
              }
            } finally {
              mobileDownloadCopyLink.disabled = false;
            }
            return;
          }

          return prepareComputerLink();
        });

        async function prepareComputerLink() {
          if (computerLink || preparingComputerLink) return;
          preparingComputerLink = true;
          mobileDownloadCopyLink.disabled = true;
          mobileDownloadCopyLink.setAttribute("aria-busy", "true");
          mobileDownloadCopyLink.textContent = "Preparing your link...";
          const controller = new AbortController();
          const timeout = window.setTimeout(() => controller.abort(), 10_000);
          try {
            const response = await fetch("/api/send-download-links", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ handoffOnly: true }),
              signal: controller.signal
            });
            if (!response.ok) throw new Error("Computer handoff returned " + response.status);
            const result = await response.json();
            if (!result || typeof result.handoffUrl !== "string") {
              throw new Error("Computer handoff response was invalid");
            }
            const url = new URL(result.handoffUrl);
            if (url.origin !== "https://sidestream.tv" || url.pathname !== "/api/send-download-links" ||
                url.searchParams.size !== 1 || !url.searchParams.get("handoff") || url.hash || url.username || url.password) {
              throw new Error("Computer handoff URL was invalid");
            }
            computerLink = result.handoffUrl;
            mobileDownloadLink.value = computerLink;
            mobileDownloadCopyLink.textContent = readyLabel;
          } catch {
            mobileDownloadStatus.textContent = "Could not create the computer link. Try again or enter your email.";
            mobileDownloadStatus.classList.add("is-error");
            mobileDownloadCopyLink.textContent = "Try again";
          } finally {
            window.clearTimeout(timeout);
            preparingComputerLink = false;
            mobileDownloadCopyLink.setAttribute("aria-busy", "false");
            mobileDownloadCopyLink.disabled = false;
          }
        }

        // Prepare before the tap: iOS sharing requires fresh user activation.
        // Keep the raw link hidden unless native sharing or copying fails.
        if (mobileDownloadMedia.matches) prepareComputerLink();
        mobileDownloadMedia.addEventListener("change", () => {
          if (mobileDownloadMedia.matches) prepareComputerLink();
        });
      }
    }
})();
