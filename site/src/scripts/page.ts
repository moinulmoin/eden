const announcer = document.querySelector<HTMLElement>("[data-announcer]");
const mobile = window.matchMedia("(max-width: 900px)");

function announce(message: string) {
  if (!announcer) return;
  announcer.textContent = "";
  window.setTimeout(() => (announcer.textContent = message), 30);
}

const storage = {
  get(key: string) {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string) {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // Private mode or blocked storage: the choice just isn't remembered.
    }
  },
};

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    announce("Couldn't copy to the clipboard.");
    return false;
  }
}

const copyTimers = new WeakMap<HTMLElement, number>();

function resetCopy(button: HTMLElement) {
  button.classList.remove("is-copied");
  const label = button.querySelector<HTMLElement>("[data-copy-label]");
  if (label) label.textContent = "Copy";
}

async function copyFrom(button: HTMLElement) {
  const text = button.dataset.copy;
  if (!text || !(await copyText(text))) return;
  announce(`Copied: ${text}`);
  if (button.dataset.copy !== text) return;
  const label = button.querySelector<HTMLElement>("[data-copy-label]");
  button.classList.add("is-copied");
  if (label) label.textContent = "Copied";
  window.clearTimeout(copyTimers.get(button));
  copyTimers.set(
    button,
    window.setTimeout(() => resetCopy(button), 1600),
  );
}

document.addEventListener("click", (event) => {
  const button = (event.target as Element).closest<HTMLElement>("[data-copy]");
  if (button) void copyFrom(button);
});

// Mobile navigation sheet.
const nav = document.querySelector<HTMLElement>("[data-nav]");
const navToggle = nav?.querySelector<HTMLButtonElement>("[data-nav-toggle]");
const navSheet = nav?.querySelector<HTMLElement>("[data-nav-sheet]");
if (nav && navToggle && navSheet) {
  const setOpen = (open: boolean) => {
    if (open) nav.setAttribute("data-open", "");
    else nav.removeAttribute("data-open");
    navToggle.setAttribute("aria-expanded", String(open));
    navToggle.setAttribute("aria-label", open ? "Close navigation" : "Open navigation");
    navSheet.hidden = !open;
  };
  navToggle.addEventListener("click", () => setOpen(navSheet.hidden));
  navSheet.addEventListener("click", (event) => {
    if ((event.target as Element).closest("a")) setOpen(false);
  });
  nav.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !navSheet.hidden) {
      setOpen(false);
      navToggle.focus();
    }
  });
  document.addEventListener("click", (event) => {
    if (!navSheet.hidden && !(event.target as Element).closest("[data-nav]")) setOpen(false);
  });
  mobile.addEventListener("change", (event) => {
    if (!event.matches) setOpen(false);
  });
}

// The hero's three garden plots are a radio group: arrows move, the choice
// rewrites the deploy command and its caption.
const plots = document.querySelector<HTMLElement>("[data-plots]");
if (plots) {
  const buttons = [...plots.querySelectorAll<HTMLButtonElement>("[data-plot]")];
  const heroCmd = document.querySelector<HTMLElement>("[data-hero-cmd]");
  const variants = heroCmd ? [...heroCmd.querySelectorAll<HTMLElement>("[data-cmd-variant]")] : [];
  const copyButton = heroCmd?.querySelector<HTMLElement>("[data-copy]") ?? null;
  const caption = plots.querySelector<HTMLElement>("[data-plot-caption]");
  const proofLink = document.querySelector<HTMLElement>("[data-hero-proof]");
  const awsGuide = document.querySelector<HTMLElement>("[data-hero-aws-guide]");

  const select = (button: HTMLButtonElement) => {
    if (button.getAttribute("aria-checked") === "true") return;
    for (const item of buttons) {
      const active = item === button;
      item.setAttribute("aria-checked", String(active));
      item.tabIndex = active ? 0 : -1;
    }
    const command = button.dataset.command!;
    for (const variant of variants) {
      if (variant.dataset.cmdVariant === button.dataset.plot) variant.setAttribute("data-is-active", "");
      else variant.removeAttribute("data-is-active");
    }
    if (copyButton) {
      copyButton.dataset.copy = command;
      copyButton.setAttribute("aria-label", `Copy the ${button.getAttribute("aria-label")} deploy command`);
      resetCopy(copyButton);
    }
    if (caption) caption.textContent = button.dataset.caption!;
    if (proofLink && awsGuide) {
      proofLink.hidden = button.dataset.plot === "aws";
      awsGuide.hidden = !proofLink.hidden;
    }
    announce(`${button.getAttribute("aria-label")} selected: ${command}`);
  };

  plots.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("[data-plot]");
    if (button) select(button);
  });

  plots.addEventListener("keydown", (event) => {
    const index = buttons.findIndex((item) => item === document.activeElement);
    if (index < 0) return;
    const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
    const backward = event.key === "ArrowLeft" || event.key === "ArrowUp";
    if (!forward && !backward) return;
    event.preventDefault();
    const next = buttons[(index + (forward ? 1 : buttons.length - 1)) % buttons.length]!;
    select(next);
    next.focus();
  });
}

// Package manager tabs in the closing CTA.
const pm = document.querySelector<HTMLElement>("[data-pm]");
if (pm) {
  const tabs = [...pm.querySelectorAll<HTMLButtonElement>("[data-pm-tab]")];
  const text = pm.querySelector<HTMLElement>("[data-cmd-text]")!;
  const copy = pm.querySelector<HTMLElement>("[data-copy]")!;

  const select = (id: string, animate: boolean) => {
    const tab = tabs.find((item) => item.dataset.pmTab === id) ?? tabs[0]!;
    for (const item of tabs) {
      const active = item === tab;
      item.setAttribute("aria-selected", String(active));
      item.tabIndex = active ? 0 : -1;
    }
    const full = tab.dataset.command!;
    const shown = mobile.matches ? tab.dataset.short! : full;
    copy.dataset.copy = full;
    if (!animate) {
      text.textContent = shown;
      return;
    }
    text.classList.add("is-swapping");
    window.setTimeout(() => {
      text.textContent = shown;
      text.classList.remove("is-swapping");
    }, 180);
  };

  select(storage.get("eden:pm") ?? "npm", false);
  mobile.addEventListener("change", () => {
    const current = tabs.find((item) => item.getAttribute("aria-selected") === "true");
    select(current?.dataset.pmTab ?? "npm", false);
  });

  pm.addEventListener("click", (event) => {
    const tab = (event.target as Element).closest<HTMLButtonElement>("[data-pm-tab]");
    if (!tab) return;
    storage.set("eden:pm", tab.dataset.pmTab!);
    select(tab.dataset.pmTab!, true);
  });

  pm.addEventListener("keydown", (event) => {
    const index = tabs.findIndex((item) => item === document.activeElement);
    if (index < 0 || (event.key !== "ArrowRight" && event.key !== "ArrowLeft")) return;
    const next = tabs[(index + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length]!;
    next.focus();
    next.click();
  });
}

// Terminal: tabs switch between recorded runs, Replay replays the current one.
const term = document.querySelector<HTMLElement>("[data-term]");
if (term) {
  const tabs = [...term.querySelectorAll<HTMLButtonElement>("[data-term-tab]")];
  const runs = [...term.querySelectorAll<HTMLElement>("[data-term-run]")];

  const play = () => {
    term.classList.remove("is-playing");
    void term.offsetWidth;
    term.classList.add("is-playing");
  };

  const show = (id: string) => {
    for (const tab of tabs) {
      const active = tab.dataset.termTab === id;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
    }
    for (const run of runs) {
      const active = run.dataset.termRun === id;
      run.classList.toggle("is-active", active);
      if (active) run.removeAttribute("aria-hidden");
      else run.setAttribute("aria-hidden", "true");
    }
    play();
  };

  term.addEventListener("click", (event) => {
    const tab = (event.target as Element).closest<HTMLButtonElement>("[data-term-tab]");
    if (tab) show(tab.dataset.termTab!);
  });

  term.addEventListener("keydown", (event) => {
    const index = tabs.findIndex((item) => item === document.activeElement);
    if (index < 0 || (event.key !== "ArrowRight" && event.key !== "ArrowLeft")) return;
    event.preventDefault();
    const next = tabs[(index + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length]!;
    next.focus();
    show(next.dataset.termTab!);
  });

  document.querySelector("[data-replay]")?.addEventListener("click", play);

  const firstView = new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        play();
        firstView.disconnect();
      }
    },
    { threshold: 0.35 },
  );
  firstView.observe(term);
}

// "How it runs" per-target tabs.
const howTabs = document.querySelector<HTMLElement>("[data-how-tabs]");
if (howTabs) {
  const tabs = [...howTabs.querySelectorAll<HTMLButtonElement>("[data-how-tab]")];
  const panels = [...document.querySelectorAll<HTMLElement>("[data-how-panel]")];

  const show = (id: string) => {
    for (const tab of tabs) {
      const active = tab.dataset.howTab === id;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
    }
    for (const panel of panels) panel.hidden = panel.dataset.howPanel !== id;
  };

  howTabs.addEventListener("click", (event) => {
    const tab = (event.target as Element).closest<HTMLButtonElement>("[data-how-tab]");
    if (tab) show(tab.dataset.howTab!);
  });

  howTabs.addEventListener("keydown", (event) => {
    const index = tabs.findIndex((item) => item === document.activeElement);
    if (index < 0 || (event.key !== "ArrowRight" && event.key !== "ArrowLeft")) return;
    event.preventDefault();
    const next = tabs[(index + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length]!;
    next.focus();
    show(next.dataset.howTab!);
  });
}

// Scroll reveals.
const revealer = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add("is-in");
      revealer.unobserve(entry.target);
    }
  },
  { rootMargin: "0px 0px -8% 0px" },
);
for (const element of document.querySelectorAll("[data-reveal]")) revealer.observe(element);
