import type { MetadataRoute } from "next"

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Digital Court OS",
    short_name: "DCOS",
    start_url: "/",
    display: "standalone",
    background_color: "hsl(220 33% 98%)",
    theme_color: "hsl(188 68% 48%)",
    icons: [
      {
        src: "/icon-512.png",
        sizes: "512x512",
        type: "image/png",
      },
    ],
  }
}
