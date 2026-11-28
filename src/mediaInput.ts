// Local media may come from uploads or remote downloads. Reject playlist and
// reference demuxers so input data cannot make the media processor open other URLs.
export const LOCAL_MEDIA_INPUT = [
  "-protocol_whitelist", "file",
  "-format_whitelist", "mov,matroska,webm,mpegts,mpeg,mpegvideo,avi,flv,asf,ogg,mp3,aac,flac,wav,au,aiff,mxf,rm,h264,hevc,dv,ivf",
];
