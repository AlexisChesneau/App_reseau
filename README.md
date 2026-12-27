# Atelier Réseau TSSR

Simulateur réseau mobile pour s'entraîner au TSSR. C'est une PWA (application web installable) en français, qui fonctionne hors ligne. Il n'y a ni serveur, ni compte, ni publicité : tout reste sur l'appareil.

**État actuel : les 5 étapes sont livrées** : bases, VLAN, routage (statique et OSPF), services (DHCP, ACL, NAT, SSH) et pare-feu à états.

## Commandes utiles

```bash
npm install        # une seule fois : installe les outils
npm run dev        # lance l'appli en mode développement (http://localhost:5173)
npm test           # tests du moteur, du terminal et des labs (sans interface)
npm run test:ui    # test de l'interface sur un écran de 390 px + captures dans captures/
npm run build      # version finale dans dist/ (c'est elle qui fonctionne hors ligne)
npm run preview    # sert la version finale en local (http://localhost:4173)
```

`npm run test:ui` utilise le Chromium installé par Playwright dans `~/.cache/ms-playwright`. Si des bibliothèques système manquent : `sudo npx playwright install-deps chromium`.

## Installer sur un téléphone

L'appli est publiée automatiquement sur GitHub Pages à chaque envoi sur `main` (fichier `.github/workflows/deploy.yml`) : **https://alexischesneau.github.io/App_reseau/**. Les tests sont lancés avant ; s'ils échouent, le site n'est pas mis à jour.

Une PWA ne s'installe et ne fonctionne hors ligne que si elle est servie en **HTTPS**. Il suffit pour cela d'un hébergement de fichiers statiques gratuit (GitHub Pages, Netlify, etc.) : on y dépose le contenu de `dist/` après `npm run build`. Aucun programme ne tourne côté serveur. Ensuite :

1. Ouvrir l'adresse sur le téléphone.
2. Utiliser « Ajouter à l'écran d'accueil ».
3. L'appli fonctionne ensuite sans réseau.

## Organisation du code

| Dossier | Rôle | Dépend de l'interface ? |
|---|---|---|
| `src/engine/` | Moteur réseau : équipements, câbles, Wi-Fi (`wifi.ts` : association, point d'accès), ARP, commutation, VLAN 802.1Q (trunk, VLAN natif, DTP simplifié, STP simplifié par VLAN), sous-interfaces, routage statique et OSPF, TTL, ping/traceroute, ACL (`acl.ts`), NAT (`nat.ts`), DHCP sur routeur ou serveur (`dhcp.ts`), DNS et Web des serveurs (`apps.ts`), SSH (`ssh.ts`), pare-feu à états (`fw.ts`), diagnostics, config running/startup, export/import | Non |
| `src/terminal/` | Terminaux : analyseur de commandes (abréviations, `?`, Tab, erreurs), commandes IOS (`ios/`), commandes du pare-feu (`fw/`), invite de commandes des postes (laptop, poste fixe, serveur) avec ping/tracert par nom, nslookup, netsh wlan et client SSH (`laptop/`) | Non |
| `src/labs/` | Labs : consigne, plan d'adressage, indices, vérifications fonctionnelles, correction | Non |
| `src/ui/` | Interface React : schéma SVG, terminal tactile, panneaux | Oui |
| `src/storage/` | Sauvegarde dans IndexedDB | — |
| `tests/` | Tests Vitest (moteur, terminal, labs) | Non |
| `scripts/` | Service worker hors ligne, icônes, test d'interface 390 px | — |

Le moteur et le terminal se testent sans navigateur (`npm test`).

## Choix techniques, en bref

- **TypeScript strict** : le code est vérifié avant de tourner, ce qui évite beaucoup d'erreurs bêtes.
- **React + Vite** : une base standard et rapide pour une interface mobile.
- **SVG** pour le schéma : net à tout niveau de zoom, et facile à toucher et déplacer.
- **IndexedDB** : la base de données intégrée au navigateur, pour la sauvegarde automatique.
- **Service worker maison** (dans `scripts/sw-plugin.ts`, une vingtaine de lignes) : il met tous les fichiers en cache pour le mode hors ligne. Je l'ai préféré à un plugin tiers, qui ajoutait des dépendances signalées comme vulnérables.
- **VLAN modélisés comme sur le câble** : chaque trame porte (ou non) une étiquette 802.1Q. Les ports en accès, les trunks, le VLAN natif et les sous-interfaces du routeur appliquent les vraies règles. Les pannes « bizarres » (VLAN natif différent, accès face à un trunk) se comportent donc comme sur un vrai switch, et le diagnostic suit la trame pour dire où elle s'arrête.
- **Base des VLAN séparée** (comme le fichier `vlan.dat`) : les VLAN créés restent après un redémarrage, même sans `copy run start`. L'affectation des ports, elle, est perdue si elle n'est pas enregistrée.
- **Paquets simulés de bout en bout** (étapes 4 et 5) : chaque ping ou connexion SSH est un vrai paquet (adresses, ports, TTL) qui traverse les ACL, la NAT et le pare-feu dans l'ordre d'un vrai routeur. Quand il est bloqué, le simulateur sait donc exactement où et pourquoi.
- **Pare-feu à états** : il garde une table des connexions (`show conn`). Une réponse passe seulement si sa demande est passée avant. Choix assumé : ICMP est suivi comme une connexion (comme avec `inspect icmp`), sinon le ping ne reviendrait jamais et les exercices seraient incompréhensibles.
- **Mots de passe** : `enable secret` et `username … secret` sont stockés sous une empreinte de la forme `$1$…`. C'est une imitation pour l'affichage, pas un vrai chiffrement.
- **Ping au rythme réel** : le résultat est calculé d'un coup (le moteur reste testable), puis l'écran affiche chaque ligne au moment où elle arriverait en vrai : une réponse par seconde sous Windows, 4 s pour un « Délai d'attente », « ! » rapides et « . » de 2 s sur IOS. Le premier ping vers un autre réseau est souvent perdu pendant la résolution ARP du routeur, comme en vrai. ^C affiche tout de suite la fin (sur un vrai PC, ^C arrêterait le ping).
- **Poste fixe et serveur** : laptop, poste fixe et serveur partagent le même modèle (une carte réseau configurée comme sous Windows). Le serveur ajoute un onglet Services : DHCP (pools), DNS (nom → adresse) et Web (une page en texte simple). Chaque requête DNS ou web est un vrai paquet (UDP 53, TCP 80) : les ACL, la NAT et le pare-feu s'y appliquent, et un blocage est expliqué comme pour un ping. Le navigateur des postes n'affiche que du texte (pas de HTML), ce qui évite tout risque d'injection.
- **Point d'accès et Wi-Fi** : le point d'accès est un pont entre ses clients Wi-Fi et son câble (Gi0). Un laptop associé (bon SSID, bonne clé) lui est relié par un lien virtuel : ARP, DHCP, ping et diagnostics fonctionnent comme sur un câble. Le VLAN du SSID suit la vraie règle : VLAN 1 sans étiquette, autre VLAN en 802.1Q (le port du switch doit être un trunk). La portée radio n'est pas simulée.
- **Vérification des labs par le résultat** : on teste ce qui marche (pings simulés, état des interfaces), pas une liste de commandes précise. Toute solution qui fonctionne est donc acceptée.
