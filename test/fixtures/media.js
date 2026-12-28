// Hanson/wechat-agent manual/recipes.md §§2.1 and 3.2 document the flat
// upload metadata and the download request. The download wire response
// structure is unverified. The inbound callback credential location is also
// undocumented and unverified. This fixture supplies bytes at the local interface.
export const credentials = {
  file_id: 'fake-reference', aes_key: 'fake-key', file_name: 'remote.pdf', file_size: 5,
};

export const imageUpload = {
  file_id: credentials.file_id, aes_key: credentials.aes_key, file_size: credentials.file_size,
  file_md5: 'fake-md5', image_width: 64, image_height: 80,
};
