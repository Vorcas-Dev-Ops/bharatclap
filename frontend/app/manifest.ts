import { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'BharatClap — Enterprise Home Services',
    short_name: 'BharatClap',
    description: 'Book trusted, verified home service professionals on-demand in Bengaluru.',
    start_url: '/',
    display: 'standalone',
    background_color: '#ffffff',
    theme_color: '#4f46e5',
    icons: [
      // Every declared size has to match the bytes on disk: /favicon.jpg is
      // 1024x1024 (it used to be advertised as 512x512, and Chrome skips an icon
      // whose declared size does not exist). The 192/512 PNGs are what Android
      // keeps for the home-screen tile and the push-notification icon.
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/favicon.jpg', sizes: '1024x1024', type: 'image/jpeg' },
    ],
  };
}
