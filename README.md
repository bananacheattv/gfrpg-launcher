# Aeloria Launcher

Launcher Electron d'Aeloria (anciennement « GrandFantacube Launcher »).

- **Mods et versions du jeu** : lus à chaque lancement depuis le manifeste publié par
  [MMORPG_MOD](https://github.com/bananacheattv/MMORPG_MOD/releases/tag/latest) → un push sur le mod met à jour les joueurs.
- **Le launcher lui-même** : augmenter `version` dans `package.json` puis push sur `main` → la CI publie l'installeur,
  les launchers installés se mettent à jour tout seuls.
- Java (runtime Mojang), Minecraft, NeoForge et les ressources sont téléchargés automatiquement (`src/game.js`).
- Connexion Microsoft via `msmc`.

Dev : `npm install` puis `npm start`.

Tests : `npm test` (serveur HTTP local, interruptions, téléchargements concurrents, verrouillage Windows simulé et garde de lancement).

## Correctif Windows 1.3.1

Les téléchargements utilisent des fichiers temporaires uniques, attendent la fermeture du flux avant vérification/renommage et ne suppriment jamais le mod installé avant son remplacement. Les écritures vers un même fichier sont sérialisées. Les refus Windows transitoires sont réessayés ; un fichier durablement verrouillé affiche un message demandant de fermer Minecraft. Les autres téléchargements actifs se terminent avant de libérer une préparation échouée.

Une seule fenêtre de launcher est autorisée par session ; un second clic ne peut pas lancer une deuxième préparation ou modifier les mods pendant que le jeu lancé par cette fenêtre tourne.

Après une erreur `ENOENT`/`EPERM` sur un fichier `.jar.part`, fermer Minecraft et le launcher, puis installer la version 1.3.1. Conserver le dossier `.grandfantacube` : il contient les mondes, les réglages et la connexion du joueur. Les anciens fichiers `.part` ne sont pas réutilisés.


### Interface 1.3.6
Fond citadelle original partagé avec le jeu, navigation et cartes translucides, boutons arrondis et police Nunito SemiBold locale (licence OFL dans src/renderer/assets/OFL-Nunito.txt). Bouton Mettre à jour directement sous Jouer. Les liens restent contrôlés par la configuration existante. Vue adaptée aux fenêtres 1100×690 et 920×600, animations réduites selon la préférence du système.

### 1.3.12
Rich Presence Discord « Dans le launcher » (même application que le jeu ; coupée pendant que le jeu tourne, `src/discord.js`) et onglet Logs (journal `launcher.log` dans `%APPDATA%\.grandfantacube`, `src/logger.js`).

### 1.3.13
Adresse du serveur : `192.168.0.130:25565` (proxy Velocity sur le réseau local). Première publication de l'option « Jouer en solo » et de la connexion au compte Aéloria (inactive tant que `accountApi` est vide).

### 1.3.14
Bouton « Jouer en solo » retiré de l’accueil.
