# Handleliste

Felles handleliste i sanntid for husstanden, med «kjøpes i butikk»-merking og knapp for å be Claude lage Oda-liste med prisforslag.

- Nettside: ren HTML/JS, publisert med GitHub Pages
- Database, innlogging og sanntid: Supabase (radsikkerhet: bare medlemmer i `household_members` ser data)
- Nøkkelen i `index.html` er Supabase sin offentlige «publishable» nøkkel. Den er laget for å ligge i nettleseren.
- Kan senere pakkes som app for iPhone og Android med Capacitor.
