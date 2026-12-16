/** Client-safe locale shape. Do not import the server resolver from client components. */
export type RequestLanguageContext = {
  language: string;
  dir: "ltr" | "rtl";
  formatLocale: string;
  regionCode: string;
  chargeCurrency: string;
  displayCurrency: string;
  timezone: string;
  marketSupportedLanguages: string[];
};
