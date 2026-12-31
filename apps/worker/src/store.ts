import { copyFile, mkdir } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { dirname, join } from "node:path";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";

export interface ObjectStore {
  put(key: string, filePath: string, contentType: string): Promise<void>;
}

/** Lokal disk (dev/test). Kalit "../" bilan chiqib ketmasligi tekshiriladi. */
export class LocalObjectStore implements ObjectStore {
  constructor(private readonly root: string) {}

  async put(key: string, filePath: string): Promise<void> {
    if (key.includes("..") || key.startsWith("/")) throw new Error("invalid object key");
    const target = join(this.root, key);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(filePath, target);
  }
}

/** S3/MinIO, SSE-KMS bilan. */
export class S3ObjectStore implements ObjectStore {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
    private readonly kmsKeyId: string,
  ) {}

  async put(key: string, filePath: string, contentType = "audio/flac"): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: createReadStream(filePath),
        ContentType: contentType,
        ServerSideEncryption: "aws:kms",
        SSEKMSKeyId: this.kmsKeyId,
      }),
    );
  }
}
