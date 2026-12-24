import { hasAndroidFnosTitlebar } from "./utils/host-layout";
import { createApp } from "vue";
import App from "./App.vue";
import "./styles.css";

// Set before mounting so topbar and sticky offsets agree on the first frame.
if (hasAndroidFnosTitlebar(navigator.userAgent)) {
  document.documentElement.dataset.fnosNativeTopbar = 'true';
}

createApp(App).mount("#app");
