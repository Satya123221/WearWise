/* weatherService — the weather seam. The server action behind it now
   serves Pune's LIVE weather from Open-Meteo (current conditions +
   8-day forecast, cached 30 minutes server-side) and falls back to
   the demo reading — labelled via `weather.source` — only when the
   live call can't be made. The UI renders the source and fetch time
   next to every reading, so live and demo are never confused. */

import { api, type ApiResponse } from "../api";

export type WeatherReading = ApiResponse<typeof api, "getWeatherOutfit">["weather"];
export type WeatherOutfitResult = ApiResponse<typeof api, "getWeatherOutfit">;

export const weatherService = {
  async getWeatherOutfit(userId: number, seed = 0): Promise<WeatherOutfitResult> {
    return api.getWeatherOutfit({ userId, seed });
  },
};
