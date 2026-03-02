import type { Config } from "tailwindcss";

const config: Config = {
  content: ["./app/**/*.{js,ts,jsx,tsx}", "./lib/**/*.{js,ts,jsx,tsx}"],
  theme: {
    extend: {
      colors: {
        surface: "#f5f8ff"
      },
      boxShadow: {
        panel: "0 8px 24px rgba(10, 30, 70, 0.08)"
      }
    }
  },
  plugins: []
};

export default config;
