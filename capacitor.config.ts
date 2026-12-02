import type { CapacitorConfig } from "@capacitor/cli";

/*
 * The iPad app: a native shell around the staff app (docs/IPAD-APP.md). It loads the live app from
 * app.8balllounge.com.au, so a deploy updates it with nothing to reinstall. The shell exists for what
 * Safari won't do: start YouTube with sound without a tap on the video, and keep the music going
 * when the iPad switches to another app or locks (ios/App/App/MainViewController.swift).
 */
const config: CapacitorConfig = {
  appId: "au.com.eightballlounge.staff",
  appName: "8 Ball Lounge",
  // Only used if the live app can't be reached: error.html says so and retries.
  webDir: "capacitor/www",
  server: {
    url: "https://app.8balllounge.com.au",
    errorPath: "error.html",
  },
  ios: {
    // The web app looks for this to know it's inside the shell (lib/client/native-shell.ts).
    appendUserAgent: "8BallLoungeApp/1",
    backgroundColor: "#0a0a0a",
    // The pages handle the notch and home bar themselves (viewport-fit=cover + safe-area insets).
    contentInset: "never",
    allowsLinkPreview: false,
  },
};

export default config;
