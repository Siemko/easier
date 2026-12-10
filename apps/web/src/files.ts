export type DeployFileContent = string | { readonly encoding: "base64"; readonly content: string };
export type DeployFiles = Record<string, DeployFileContent>;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const BASE64_CHUNK = 0x8000;

export function encodeBytes(bytes: Uint8Array): DeployFileContent {
  if (!bytes.includes(0)) {
    try {
      return utf8Decoder.decode(bytes);
    } catch {}
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK));
  }
  return { encoding: "base64", content: btoa(binary) };
}

export async function encodeFile(file: Blob): Promise<DeployFileContent> {
  return encodeBytes(new Uint8Array(await file.arrayBuffer()));
}
