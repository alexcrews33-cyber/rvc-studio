"use strict";

const elementIds = [
  "error-banner",
  "server-url",
  "save-test-button",
  "connection-status",
  "refresh-models-button",
  "model-select",
  "load-model-button",
  "model-upload",
  "input-audio-file",
  "record-button",
  "input-audio-name",
  "audio-preview",
  "pitch-shift",
  "pitch-shift-value",
  "pitch-method",
  "index-rate",
  "index-rate-value",
  "protect",
  "protect-value",
  "rms-mix-rate",
  "rms-mix-rate-value",
  "convert-button",
  "progress-container",
  "progress-label",
  "progress-percent",
  "conversion-progress",
  "converted-audio",
  "download-button",
];

const elements = Object.fromEntries(
  elementIds.map((id) => {
    const element = document.getElementById(id);
    if (!element) {
      throw new Error(`Required page element is missing: #${id}`);
    }
    return [id, element];
  }),
);

const SETTINGS_KEY = "rvc-studio-settings";
const SERVER_URL_KEY = "rvc-studio-server-url";
const defaultSettings = {
  pitchShift: 0,
  pitchMethod: "rmvpe",
  indexRate: 0.75,
  protect: 0.33,
  rmsMixRate: 0.25,
};

let inputAudioFile = null;
let inputAudioUrl = null;
let convertedAudioUrl = null;
let mediaRecorder = null;
let recordingChunks = [];
let microphoneStream = null;
let isConverting = false;

function showError(message) {
  elements["error-banner"].textContent = message;
  elements["error-banner"].hidden = false;
}

function clearError() {
  elements["error-banner"].textContent = "";
  elements["error-banner"].hidden = true;
}

function setConnectionStatus(message, state = "") {
  const badge = elements["connection-status"];
  badge.textContent = message;
  if (state) {
    badge.dataset.state = state;
  } else {
    delete badge.dataset.state;
  }
}

function normalizedServerUrl() {
  const rawUrl = elements["server-url"].value.trim();
  if (!rawUrl) {
    throw new Error("Enter your server URL first.");
  }

  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Enter a valid server URL, including http:// or https://.");
  }

  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("The server URL must use http:// or https://.");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("The server URL must not include credentials, a query, or a fragment.");
  }

  return url.href.replace(/\/+$/, "");
}

function apiUrl(path) {
  const serverUrl = normalizedServerUrl();
  return `${serverUrl}/${path.replace(/^\/+/, "")}`;
}

function readSettings() {
  const stored = localStorage.getItem(SETTINGS_KEY);
  if (!stored) {
    return { ...defaultSettings };
  }

  try {
    const parsed = JSON.parse(stored);
    return {
      pitchShift: clampNumber(parsed.pitchShift, -12, 12, defaultSettings.pitchShift),
      pitchMethod: ["rmvpe", "harvest", "crepe", "pm"].includes(parsed.pitchMethod)
        ? parsed.pitchMethod
        : defaultSettings.pitchMethod,
      indexRate: clampNumber(parsed.indexRate, 0, 1, defaultSettings.indexRate),
      protect: clampNumber(parsed.protect, 0, 0.5, defaultSettings.protect),
      rmsMixRate: clampNumber(parsed.rmsMixRate, 0, 1, defaultSettings.rmsMixRate),
    };
  } catch (error) {
    throw new Error(`Saved settings could not be read: ${error.message}`);
  }
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function currentSettings() {
  return {
    pitchShift: Number(elements["pitch-shift"].value),
    pitchMethod: elements["pitch-method"].value,
    indexRate: Number(elements["index-rate"].value),
    protect: Number(elements.protect.value),
    rmsMixRate: Number(elements["rms-mix-rate"].value),
  };
}

function updateSettingsDisplay() {
  elements["pitch-shift-value"].value = elements["pitch-shift"].value;
  elements["index-rate-value"].value = Number(elements["index-rate"].value).toFixed(2);
  elements["protect-value"].value = Number(elements.protect.value).toFixed(2);
  elements["rms-mix-rate-value"].value = Number(elements["rms-mix-rate"].value).toFixed(2);
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(currentSettings()));
  } catch (error) {
    showError(`Settings could not be saved on this device: ${error.message}`);
  }
}

function applySettings(settings) {
  elements["pitch-shift"].value = String(settings.pitchShift);
  elements["pitch-method"].value = settings.pitchMethod;
  elements["index-rate"].value = String(settings.indexRate);
  elements.protect.value = String(settings.protect);
  elements["rms-mix-rate"].value = String(settings.rmsMixRate);
  updateSettingsDisplay();
}

async function responseError(response) {
  const text = await response.text();
  if (!text) {
    return `Server returned HTTP ${response.status}.`;
  }
  try {
    const data = JSON.parse(text);
    return data.detail || data.message || data.error || `Server returned HTTP ${response.status}.`;
  } catch {
    return text.slice(0, 300);
  }
}

async function fetchJson(path, options = {}) {
  const response = await fetch(apiUrl(path), options);
  if (!response.ok) {
    throw new Error(await responseError(response));
  }
  const contentType = response.headers.get("content-type") || "";
  if (response.status === 204 || !contentType.includes("application/json")) {
    return null;
  }
  return response.json();
}

function getModelNames(data) {
  const models = Array.isArray(data) ? data : data?.models ?? data?.data;
  if (!Array.isArray(models)) {
    throw new Error("The server returned an unexpected model list.");
  }
  return models.map((model) => {
    if (typeof model === "string") {
      return model;
    }
    return model?.model_name ?? model?.name ?? model?.id ?? "";
  }).filter((name) => typeof name === "string" && name.length > 0);
}

function populateModels(data, preferredModel = "") {
  const names = getModelNames(data);
  const select = elements["model-select"];
  select.replaceChildren();
  if (names.length === 0) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No models found";
    select.append(option);
    select.disabled = true;
    elements["load-model-button"].disabled = true;
    return;
  }

  for (const name of names) {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    select.append(option);
  }
  if (preferredModel && names.includes(preferredModel)) {
    select.value = preferredModel;
  }
  select.disabled = false;
  elements["load-model-button"].disabled = false;
}

async function refreshModels() {
  clearError();
  try {
    const data = await fetchJson("/models");
    populateModels(data);
    setConnectionStatus("Connected", "connected");
  } catch (error) {
    setConnectionStatus("Connection failed", "error");
    showError(`Could not load models: ${error.message}`);
    throw error;
  }
}

async function saveAndTestConnection() {
  clearError();
  try {
    const serverUrl = normalizedServerUrl();
    elements["server-url"].value = serverUrl;
    localStorage.setItem(SERVER_URL_KEY, serverUrl);
    setConnectionStatus("Testing…");
    await refreshModels();
  } catch (error) {
    setConnectionStatus("Connection failed", "error");
    showError(`Connection failed: ${error.message}`);
  }
}

async function loadModel() {
  clearError();
  const modelName = elements["model-select"].value;
  if (!modelName) {
    showError("Choose a voice model to load.");
    return;
  }

  const button = elements["load-model-button"];
  button.disabled = true;
  button.textContent = "Loading…";
  try {
    await fetchJson(`/models/${encodeURIComponent(modelName)}`, { method: "POST" });
    setConnectionStatus("Model loaded", "connected");
  } catch (error) {
    showError(`Could not load model: ${error.message}`);
  } finally {
    button.textContent = "Load Model";
    button.disabled = elements["model-select"].disabled;
  }
}

function setInputAudio(file) {
  if (inputAudioUrl) {
    URL.revokeObjectURL(inputAudioUrl);
  }
  inputAudioFile = file;
  inputAudioUrl = URL.createObjectURL(file);
  elements["audio-preview"].src = inputAudioUrl;
  elements["audio-preview"].hidden = false;
  elements["input-audio-name"].textContent = file.name;
  elements["convert-button"].disabled = false;
}

async function uploadModel() {
  clearError();
  const file = elements["model-upload"].files[0];
  if (!file) {
    return;
  }
  if (!file.name.toLowerCase().endsWith(".zip")) {
    showError("Choose a .zip model file.");
    elements["model-upload"].value = "";
    return;
  }

  const formData = new FormData();
  formData.append("file", file, file.name);
  try {
    const result = await fetchJson("/upload_model", { method: "POST", body: formData });
    const preferredName = result?.model_name ?? result?.name ?? "";
    await refreshModels();
    if (preferredName) {
      elements["model-select"].value = preferredName;
    }
    setConnectionStatus("Model uploaded", "connected");
  } catch (error) {
    showError(`Could not upload model: ${error.message}`);
  } finally {
    elements["model-upload"].value = "";
  }
}

async function toggleRecording() {
  clearError();
  if (mediaRecorder?.state === "recording") {
    mediaRecorder.stop();
    elements["record-button"].disabled = true;
    elements["record-button"].textContent = "Saving…";
    return;
  }

  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    showError("Microphone recording is not supported by this browser.");
    return;
  }

  try {
    microphoneStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mimeType = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"]
      .find((type) => MediaRecorder.isTypeSupported(type));
    mediaRecorder = mimeType
      ? new MediaRecorder(microphoneStream, { mimeType })
      : new MediaRecorder(microphoneStream);
    recordingChunks = [];
    mediaRecorder.addEventListener("dataavailable", (event) => {
      if (event.data.size > 0) {
        recordingChunks.push(event.data);
      }
    });
    mediaRecorder.addEventListener("stop", () => {
      const type = mediaRecorder.mimeType || "audio/webm";
      const extension = type.includes("mp4") ? "m4a" : "webm";
      const recording = new File(recordingChunks, `recording.${extension}`, { type });
      setInputAudio(recording);
      microphoneStream?.getTracks().forEach((track) => track.stop());
      microphoneStream = null;
      elements["record-button"].disabled = false;
      elements["record-button"].textContent = "Record Mic";
    }, { once: true });
    mediaRecorder.start();
    elements["record-button"].textContent = "Stop Recording";
  } catch (error) {
    microphoneStream?.getTracks().forEach((track) => track.stop());
    microphoneStream = null;
    elements["record-button"].textContent = "Record Mic";
    showError(`Could not start microphone recording: ${error.message}`);
  }
}

function audioToBase64(file) {
  return file.arrayBuffer().then((buffer) => {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    return btoa(binary);
  });
}

function decodeBase64Audio(value) {
  const base64 = value.replace(/^data:audio\/[^;]+;base64,/, "");
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: "audio/wav" });
}

async function getConvertedAudio(response) {
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    return response.blob();
  }

  const data = await response.json();
  const encodedAudio = data.audio_base64 ?? data.audio ?? data.wav_base64;
  if (typeof encodedAudio === "string") {
    return decodeBase64Audio(encodedAudio);
  }
  throw new Error("The server response did not contain converted audio.");
}

function updateProgress(value, message) {
  elements["conversion-progress"].value = value;
  elements["progress-percent"].textContent = `${value}%`;
  elements["progress-label"].textContent = message;
}

async function convertVoice() {
  clearError();
  if (isConverting) {
    return;
  }
  if (!inputAudioFile) {
    showError("Choose an audio file or record audio before converting.");
    return;
  }
  if (!elements["model-select"].value) {
    showError("Choose a voice model before converting.");
    return;
  }

  isConverting = true;
  elements["convert-button"].disabled = true;
  elements["progress-container"].hidden = false;
  elements["download-button"].disabled = true;
  updateProgress(10, "Preparing audio…");

  try {
    const settings = currentSettings();
    await fetchJson("/params", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pitch_shift: settings.pitchShift,
        pitch_method: settings.pitchMethod,
        index_rate: settings.indexRate,
        protect: settings.protect,
        rms_mix_rate: settings.rmsMixRate,
      }),
    });
    updateProgress(35, "Uploading audio…");

    const audioBase64 = await audioToBase64(inputAudioFile);
    updateProgress(55, "Converting voice…");
    const response = await fetch(apiUrl("/convert"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        audio_base64: audioBase64,
        model_name: elements["model-select"].value,
        filename: inputAudioFile.name,
      }),
    });
    if (!response.ok) {
      throw new Error(await responseError(response));
    }

    const audioBlob = await getConvertedAudio(response);
    if (!audioBlob.size) {
      throw new Error("The server returned an empty audio file.");
    }
    if (convertedAudioUrl) {
      URL.revokeObjectURL(convertedAudioUrl);
    }
    convertedAudioUrl = URL.createObjectURL(audioBlob);
    elements["converted-audio"].src = convertedAudioUrl;
    elements["converted-audio"].hidden = false;
    elements["download-button"].disabled = false;
    updateProgress(100, "Conversion complete");
  } catch (error) {
    updateProgress(0, "Conversion failed");
    showError(`Could not convert audio: ${error.message}`);
  } finally {
    isConverting = false;
    elements["convert-button"].disabled = !inputAudioFile;
  }
}

function downloadConvertedAudio() {
  if (!convertedAudioUrl) {
    showError("Convert audio before downloading the result.");
    return;
  }
  const link = document.createElement("a");
  link.href = convertedAudioUrl;
  link.download = "rvc-studio-converted.wav";
  document.body.append(link);
  link.click();
  link.remove();
}

function initialize() {
  try {
    const storedUrl = localStorage.getItem(SERVER_URL_KEY);
    if (storedUrl) {
      elements["server-url"].value = storedUrl;
    }
    applySettings(readSettings());
  } catch (error) {
    showError(error.message);
  }

  for (const id of ["pitch-shift", "pitch-method", "index-rate", "protect", "rms-mix-rate"]) {
    elements[id].addEventListener("input", () => {
      updateSettingsDisplay();
      saveSettings();
    });
  }
  elements["save-test-button"].addEventListener("click", saveAndTestConnection);
  elements["refresh-models-button"].addEventListener("click", () => {
    refreshModels().catch((error) => {
      setConnectionStatus("Connection failed", "error");
      showError(`Could not load models: ${error.message}`);
    });
  });
  elements["load-model-button"].addEventListener("click", loadModel);
  elements["model-upload"].addEventListener("change", uploadModel);
  elements["input-audio-file"].addEventListener("change", (event) => {
    const [file] = event.target.files;
    if (file) {
      clearError();
      setInputAudio(file);
    }
  });
  elements["record-button"].addEventListener("click", toggleRecording);
  elements["convert-button"].addEventListener("click", convertVoice);
  elements["download-button"].addEventListener("click", downloadConvertedAudio);
}

initialize();
