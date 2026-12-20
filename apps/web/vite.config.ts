import { defineConfig } from "vite";
import react from "@vitejs/plugin-react"; // если используется
import mkcert from "vite-plugin-mkcert";

export default defineConfig({
  plugins: [
    react(),
    mkcert(), // подключаем плагин
  ],
  server: {
    host: "0.0.0.0", // или true, чтобы слушать все интерфейсы
    // для Vite 5+ опция https: true не требуется, плагин сам всё настроит[reference:0]
  },
});
