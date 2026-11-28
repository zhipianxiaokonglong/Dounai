/** 媒体地址解析端口：把 audio_ref 变成宿主可播放的 URL。 */
export interface MediaResolver {
  resolve(audioRef: string | null): string | null;
}
