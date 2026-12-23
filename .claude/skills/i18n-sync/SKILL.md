---
name: i18n-sync
description: >
  Synchronise les fichiers de locale GitWand. Se déclencher dès que l'utilisateur
  parle d'ajouter une string UI, d'un texte dans l'interface, d'internationalisation,
  de traduction, d'une clé manquante dans une locale, de sync entre les langues,
  ou d'une nouvelle feature qui affiche du texte à l'utilisateur.
---

# Skill : i18n-sync

**Objectif :** chaque texte visible existe dans les 5 langues, traduit, avec les mêmes
termes que l'existant.

**Où** (`apps/desktop/src/locales/`) : `*.ts` en général ; `workspace/` pour le workspace
v4 ; `explain/` pour les explications de conflits. `en.ts` fait référence, y compris pour
l'ordre. Les deux derniers ne sont jamais importés dans le chunk principal.

**Limites :** traduire tout de suite. Une clé orpheline est retirée si plus rien ne
l'utilise, clés construites à l'exécution comprises ; sinon la signaler.

**Accepté quand :** aucune clé manquante ni orpheline, mêmes paramètres partout, `vue-tsc`
et les tests de locales passent. Dire quelles traductions n'ont pas été relues par un natif.
