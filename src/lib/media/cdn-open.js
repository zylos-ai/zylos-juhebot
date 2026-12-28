import { DownloadError } from './download-guard.js';

export class UploadError extends Error {
  constructor(code, retryable = false) {
    super('Juhebot media upload failed: ' + code);
    this.code = code;
    this.retryable = retryable;
  }
}

function fileType(kind) {
  return kind === 'image' ? 2 : 5;
}

function requiredString(value) {
  return typeof value === 'string' && value.length > 0;
}

// The byte-source operation is supplied separately from GuidRequest. The
// provider's download response and byte transport still require verification.
export function createOpenMediaBackend({ call, openDownload }) {
  return {
    async upload({ account, kind, size, fileName, publicUrl }) {
      let response;
      try {
        response = await call({
          caller: 'worker', endpoint: '/cloud/cdn_upload', expectedGuid: account.guid,
          data: { url: publicUrl, file_type: fileType(kind) },
        });
      } catch (error) {
        throw new UploadError('UPSTREAM', error.outcome === 'unknown');
      }
      if (response?.file_size !== size) throw new UploadError('SIZE_MISMATCH');
      const { file_id, aes_key, file_md5, file_size } = response;
      if (![file_id, aes_key, file_md5].every(requiredString)) throw new UploadError('INVALID_RESPONSE');
      const sendFields = { file_id, aes_key, file_md5, file_size };
      if (kind === 'image') {
        // Hanson/wechat-agent manual/recipes.md §1.3 describes the personal WeChat thumbnail mapping.
        if (!(response.image_width > 0) || !(response.image_height > 0)) {
          throw new UploadError('INVALID_RESPONSE');
        }
        Object.assign(sendFields, {
          thumb_width: response.image_width, thumb_height: response.image_height,
          thumb_file_size: file_size,
        });
      } else {
        sendFields.file_name = fileName;
      }
      return { ref: file_id, sendFields };
    },
    async open({ account, kind, msgFields, maxBytes }) {
      const { file_id, aes_key, file_name, file_size } = msgFields;
      if (![file_id, aes_key].every(requiredString)) throw new DownloadError('UPSTREAM');
      if (file_size > maxBytes) throw new DownloadError('TOO_LARGE');
      try {
        const request = {
          caller: 'dispatcher', endpoint: '/cloud/cdn_download', expectedGuid: account.guid,
          data: { file_id, aes_key, file_name, file_size, file_type: fileType(kind) },
        };
        if (!openDownload) throw new DownloadError('UPSTREAM');
        return await openDownload(request);
      } catch (error) {
        if (error instanceof DownloadError) throw error;
        throw new DownloadError('UPSTREAM', true);
      }
    },
  };
}
