import { isFirefox } from "@/shared/browser-info";

const isFirefoxForAndroid = isFirefox && /Android/.test(navigator.userAgent);

export const canLookUpDownloads = !isFirefoxForAndroid;
