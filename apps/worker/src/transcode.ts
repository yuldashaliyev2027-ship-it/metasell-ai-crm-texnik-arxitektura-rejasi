import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * Yozuvni 16 kHz FLAC ga o'tkazadi. Kanallar saqlanadi (stereo bo'lsa 2 kanal):
 * diarizatsiya uchun 0 = menejer, 1 = mijoz. -ac berilmagan — kanal soni o'zgarmaydi.
 */
export async function transcodeToFlac(inputPath: string, outputPath: string, timeoutMs = 300_000): Promise<void> {
  await run(
    "ffmpeg",
    [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
      // Fayl begona: playlist (HLS/concat) orqali lokal fayl yoki tarmoqqa chiqishni yopamiz.
      "-protocol_whitelist", "file",
      "-format_whitelist", "wav,mp3,ogg,flac,aac,amr,mov,matroska",
      "-i", inputPath, "-vn", "-ar", "16000", "-c:a", "flac", outputPath,
    ],
    { timeout: timeoutMs, maxBuffer: 1024 * 1024 },
  );
}
