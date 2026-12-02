export type ColorSchemePreference = "light" | "dark" | "light dark";
export type ResolvedScheme = "light" | "dark";

const STORAGE_KEY = "color-scheme";

export function normalizeStoredColorScheme(
  raw: string | null | undefined,
): ColorSchemePreference {
  if (raw === "light" || raw === "dark") return raw;
  return "light dark";
}

export function resolveRenderedScheme(
  metaContent: string | null | undefined,
  systemPrefersDark: boolean,
): ResolvedScheme {
  if (metaContent === "dark") return "dark";
  if (metaContent === "light") return "light";
  return systemPrefersDark ? "dark" : "light";
}

/**
 * Implements two-state toggle over tri-state model ("light dark" | "light" | "dark"):
 * - Picks the opposite of the currently rendered scheme.
 * - If that target matches the current OS preference, removes the stored override ("light dark").
 * - Otherwise stores the literal target scheme.
 */
export function computeNextColorScheme(
  currentMetaContent: string | null | undefined,
  systemPrefersDark: boolean,
): { stored: "light" | "dark" | null; metaContent: ColorSchemePreference } {
  const rendered = resolveRenderedScheme(currentMetaContent, systemPrefersDark);
  const target: ResolvedScheme = rendered === "dark" ? "light" : "dark";
  const systemScheme: ResolvedScheme = systemPrefersDark ? "dark" : "light";

  if (target === systemScheme) {
    return { stored: null, metaContent: "light dark" };
  }
  return { stored: target, metaContent: target };
}

const THEME_COLOR_LIGHT = "#e8edf4";
const THEME_COLOR_DARK = "#080f17";

export function syncThemeColorMeta(
  doc: Pick<Document, "querySelectorAll">,
  metaContent: string | null | undefined,
): void {
  const metas = doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
  metas.forEach((el) => {
    if (metaContent === "dark") {
      el.setAttribute("content", THEME_COLOR_DARK);
    } else if (metaContent === "light") {
      el.setAttribute("content", THEME_COLOR_LIGHT);
    } else {
      const slot = el.getAttribute("data-theme-color");
      el.setAttribute(
        "content",
        slot === "dark" ? THEME_COLOR_DARK : THEME_COLOR_LIGHT,
      );
    }
  });
}

let globalThemeListenersBound = false;

export function initThemeToggle(): void {
  if (typeof document === "undefined" || typeof window === "undefined") return;

  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (!meta) return;

  syncThemeColorMeta(document, meta.getAttribute("content"));

  const toggleBtns = document.querySelectorAll<HTMLButtonElement>("[data-theme-toggle]");
  if (toggleBtns.length === 0) return;

  const mq = window.matchMedia("(prefers-color-scheme: dark)");

  const syncAriaState = (content: string | null) => {
    const rendered = resolveRenderedScheme(content, mq.matches);
    const isDark = rendered === "dark";
    document.querySelectorAll<HTMLButtonElement>("[data-theme-toggle]").forEach((btn) => {
      btn.setAttribute("aria-pressed", isDark ? "true" : "false");
      btn.setAttribute(
        "aria-label",
        isDark ? "Cambiar a modo claro" : "Cambiar a modo oscuro",
      );
    });
  };

  const applyMeta = (content: ColorSchemePreference) => {
    const currentMeta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    if (!currentMeta) return;
    currentMeta.setAttribute("content", content);
    syncThemeColorMeta(document, content);
    syncAriaState(content);
  };

  syncAriaState(meta.getAttribute("content"));

  toggleBtns.forEach((toggleBtn) => {
    if (toggleBtn.dataset.themeInitialized === "true") return;
    toggleBtn.dataset.themeInitialized = "true";
    toggleBtn.addEventListener("click", () => {
      const currentMeta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
      if (!currentMeta) return;
      const next = computeNextColorScheme(currentMeta.getAttribute("content"), mq.matches);
      applyMeta(next.metaContent);
      try {
        if (next.stored === null) {
          window.localStorage.removeItem(STORAGE_KEY);
        } else {
          window.localStorage.setItem(STORAGE_KEY, next.stored);
        }
      } catch {
        // Safe no-op when storage is blocked in private mode
      }
    });
  });

  if (!globalThemeListenersBound) {
    globalThemeListenersBound = true;
    mq.addEventListener("change", () => {
      const currentMeta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
      syncAriaState(currentMeta?.getAttribute("content") ?? null);
    });

    window.addEventListener("storage", (event) => {
      if (event.key !== STORAGE_KEY) return;
      applyMeta(normalizeStoredColorScheme(event.newValue));
    });
  }
}
