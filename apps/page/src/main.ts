import Overlays from "@loadsheet/ui/components/Overlays.vue";
import { cliHome, inlinedReport } from "@loadsheet/ui/report";
import { createLoadsheet } from "@loadsheet/ui/state";
import { createApp, h } from "vue";
import { RouterView, createRouter, createWebHashHistory } from "vue-router";
import { routes } from "./routes";
import "@loadsheet/ui/styles.css";
import "./page.css";

// The theme ThemeToggle saved, else the system's; blocked storage reads as none.
let savedTheme: string | null = null;
try {
  savedTheme = localStorage.getItem("theme");
} catch {
  // Blocked storage reads as no saved theme.
}
document.documentElement.dataset.theme =
  savedTheme ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");

const fromPage = inlinedReport(document);
const home = fromPage && cliHome(fromPage);
const route = fromPage && document.getElementById("report")?.dataset.route;
const loadsheet = createLoadsheet({
  report: fromPage,
  packs: home?.packs,
  // A page the CLI served or wrote is on 127.0.0.1 or on disk, where no one else can open it.
  shareBase: () => (fromPage ? "https://loadsheet.dev/" : `${location.origin}${location.pathname}`),
  shareForm: fromPage ? "path" : "hash",
});

// Hash history: the same file works from disk, from `loadsheet --ui` and on a static host.
const router = createRouter({
  history: createWebHashHistory(),
  scrollBehavior(to, from) {
    if (to.name === "wrapped" && from.name === "wrapped") return false;
    // The table centres the row selected on the map.
    if (
      from.name === "report" &&
      from.query.view !== "table" &&
      to.name === "report" &&
      to.query.view === "table" &&
      document.querySelector(".ccard.room")
    )
      return false;
    return { top: 0 };
  },
  routes: routes(route ? decodeURIComponent(route) : home?.route),
});

// A shared link carries its report in the URL; mount once it is read, so the first paint is that report.
const code = new URLSearchParams(location.hash.split("?")[1] ?? "").get("r");
void (code && !fromPage ? loadsheet.openShareCode(code) : Promise.resolve()).then(() =>
  createApp({ render: () => [h(RouterView), h(Overlays)] })
    .use(loadsheet)
    .use(router)
    .mount("#app"),
);
