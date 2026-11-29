export interface UploadedFileRef {
  uri: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  state: 'PROCESSING' | 'ACTIVE' | 'FAILED';
  expiresAt?: Date;
}

export interface FileUploadRequest {
  sourceUrl: string;
  mimeType: string;
  displayName: string;
  sizeBytes: number;
  sourceCacheKey?: string;
}

export interface FileSearchChunk {
  text: string;
  sourceTitle?: string;
  sourceUri?: string;
  score?: number;
}

export interface IFilesPort {
  uploadFromUrl(request: FileUploadRequest): Promise<UploadedFileRef>;
  uploadTextBuffer(content: string, displayName: string): Promise<UploadedFileRef>;
  getFile(name: string): Promise<UploadedFileRef | null>;
  deleteFile(name: string): Promise<void>;
  sweepCache(): number;
  clearCache(): void;
  getCacheSize(): number;
}

export interface IFileSearchPort {
  search(
    query: string,
    storeName: string,
    topK?: number,
  ): Promise<FileSearchChunk[]>;
}
