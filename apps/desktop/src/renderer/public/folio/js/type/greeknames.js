// What an edition in Greek has over its pages: its author in the genitive on the left, its title on the right (ΠΛΑΤΩΝΟΣ · ΦΙΛΗΒΟΣ), whatever
// the library that gave the text calls the two. The title's Greek name comes with the text, if the library knows it, or from this list.
const AUTHORS = `homer Ὁμήρου|hesiod Ἡσιόδου|aeschylus Αἰσχύλου|sophocles Σοφοκλέους|euripides Εὐριπίδου|aristophanes Ἀριστοφάνους|menander Μενάνδρου|pindar Πινδάρου|bacchylides Βακχυλίδου|theognis Θεόγνιδος|herodotus Ἡροδότου|thucydides Θουκυδίδου|xenophon Ξενοφῶντος|plato Πλάτωνος|aristotle Ἀριστοτέλους|theophrastus Θεοφράστου|demosthenes Δημοσθένους|lysias Λυσίου|isocrates Ἰσοκράτους|aeschines Αἰσχίνου|isaeus Ἰσαίου|antiphon Ἀντιφῶντος|andocides Ἀνδοκίδου|lycurgus Λυκούργου|hyperides Ὑπερείδου|dinarchus Δεινάρχου|polybius Πολυβίου|plutarch Πλουτάρχου|lucian Λουκιανοῦ|plotinus Πλωτίνου|proclus Πρόκλου|porphyry Πορφυρίου|iamblichus Ἰαμβλίχου|damascius Δαμασκίου|simplicius Σιμπλικίου|olympiodorus Ὀλυμπιοδώρου|ammonius Ἀμμωνίου|epictetus Ἐπικτήτου|marcus aurelius Μάρκου Ἀντωνίνου|epicurus Ἐπικούρου|euclid Εὐκλείδου|archimedes Ἀρχιμήδους|ptolemy Πτολεμαίου|hippocrates Ἱπποκράτους|galen Γαληνοῦ|apollonius rhodius Ἀπολλωνίου Ῥοδίου|callimachus Καλλιμάχου|theocritus Θεοκρίτου|strabo Στράβωνος|pausanias Παυσανίου|diodorus Διοδώρου|arrian Ἀρριανοῦ|appian Ἀππιανοῦ|josephus Ἰωσήπου|philo Φίλωνος|diogenes laertius Διογένους Λαερτίου|athenaeus Ἀθηναίου|longus Λόγγου|sextus empiricus Σέξτου Ἐμπειρικοῦ|aelian Αἰλιανοῦ|babrius Βαβρίου|aesop Αἰσώπου`;
const TITLES = `iliad Ἰλιάς|odyssey Ὀδύσσεια|theogony Θεογονία|works and days Ἔργα καὶ Ἡμέραι|shield of heracles Ἀσπὶς Ἡρακλέους|persians Πέρσαι|seven against thebes Ἑπτὰ ἐπὶ Θήβας|suppliants Ἱκέτιδες|suppliant women Ἱκέτιδες|agamemnon Ἀγαμέμνων|libation bearers Χοηφόροι|choephoroi Χοηφόροι|eumenides Εὐμενίδες|prometheus bound Προμηθεὺς Δεσμώτης|ajax Αἴας|antigone Ἀντιγόνη|trachiniae Τραχίνιαι|women of trachis Τραχίνιαι|oedipus tyrannus Οἰδίπους Τύραννος|oedipus the king Οἰδίπους Τύραννος|oedipus rex Οἰδίπους Τύραννος|electra Ἠλέκτρα|philoctetes Φιλοκτήτης|oedipus at colonus Οἰδίπους ἐπὶ Κολωνῷ|cyclops Κύκλωψ|alcestis Ἄλκηστις|medea Μήδεια|heracleidae Ἡρακλεῖδαι|children of heracles Ἡρακλεῖδαι|hippolytus Ἱππόλυτος|andromache Ἀνδρομάχη|hecuba Ἑκάβη|heracles Ἡρακλῆς|trojan women Τρῳάδες|iphigenia in tauris Ἰφιγένεια ἡ ἐν Ταύροις|iphigenia among the taurians Ἰφιγένεια ἡ ἐν Ταύροις|ion Ἴων|helen Ἑλένη|phoenissae Φοίνισσαι|phoenician women Φοίνισσαι|orestes Ὀρέστης|bacchae Βάκχαι|iphigenia in aulis Ἰφιγένεια ἡ ἐν Αὐλίδι|iphigenia at aulis Ἰφιγένεια ἡ ἐν Αὐλίδι|rhesus Ῥῆσος|acharnians Ἀχαρνῆς|knights Ἱππῆς|clouds Νεφέλαι|wasps Σφῆκες|peace Εἰρήνη|birds Ὄρνιθες|lysistrata Λυσιστράτη|thesmophoriazusae Θεσμοφοριάζουσαι|frogs Βάτραχοι|ecclesiazusae Ἐκκλησιάζουσαι|assemblywomen Ἐκκλησιάζουσαι|wealth Πλοῦτος|plutus Πλοῦτος|euthyphro Εὐθύφρων|apology Ἀπολογία|crito Κρίτων|phaedo Φαίδων|cratylus Κρατύλος|theaetetus Θεαίτητος|sophist Σοφιστής|statesman Πολιτικός|parmenides Παρμενίδης|philebus Φίληβος|symposium Συμπόσιον|phaedrus Φαῖδρος|alcibiades 1 Ἀλκιβιάδης αʹ|alcibiades 2 Ἀλκιβιάδης βʹ|hipparchus Ἵππαρχος|lovers Ἐρασταί|theages Θεάγης|charmides Χαρμίδης|laches Λάχης|lysis Λύσις|euthydemus Εὐθύδημος|protagoras Πρωταγόρας|gorgias Γοργίας|meno Μένων|hippias major Ἱππίας μείζων|hippias minor Ἱππίας ἐλάττων|menexenus Μενέξενος|cleitophon Κλειτοφῶν|republic Πολιτεία|timaeus Τίμαιος|critias Κριτίας|minos Μίνως|laws Νόμοι|epinomis Ἐπινομίς|letters Ἐπιστολαί|histories Ἱστορίαι|anabasis Ἀνάβασις|cyropaedia Κύρου Παιδεία|hellenica Ἑλληνικά|memorabilia Ἀπομνημονεύματα|economics Οἰκονομικός|nicomachean ethics Ἠθικὰ Νικομάχεια|eudemian ethics Ἠθικὰ Εὐδήμια|metaphysics Τὰ μετὰ τὰ φυσικά|physics Φυσικὴ ἀκρόασις|politics Πολιτικά|poetics Περὶ ποιητικῆς|rhetoric Τέχνη ῥητορική|categories Κατηγορίαι|on the soul Περὶ ψυχῆς|de anima Περὶ ψυχῆς|on interpretation Περὶ ἑρμηνείας|constitution of the athenians Ἀθηναίων Πολιτεία|enneads Ἐννεάδες|argonautica Ἀργοναυτικά`;
const table = (s) => new Map(s.split('|').map((x) => x.match(/^([a-z0-9 ]+) (\S.*)$/).slice(1)));
let authors;
let titles;
const GREEK = /[\u0370-\u03ff\u1f00-\u1fff]/;
const LETTERS = 'ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩ';
const roman = (t) => [...t.toUpperCase()].reduce((n, c, i, a) => n + ((v) => (v < ({ I: 1, V: 5, X: 10, L: 50, C: 100 }[a[i + 1]] || 0) ? -v : v))({ I: 1, V: 5, X: 10, L: 50, C: 100 }[c] || 0), 0);

/** { title, author } in Greek for a text in Greek; either may be ''. */
export function greekNames(story) {
  authors ||= table(AUTHORS);
  titles ||= table(TITLES);
  const flat = (t) => (t || '').toLowerCase().replace(/^the /, '').replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim();
  // (“Plato of Athens”, “PLATO Phil.”, “Homer”)
  const who = flat((story.author || '').replace(/\s+of\s.*$|,.*$|\s+\p{Lu}\p{Ll}+\.(?:\s.*)?$/u, ''));
  const title = [story.greekTitle, story.title, story.subtitle].find((t) => t && GREEK.test(t) && !/[a-z]/i.test(t)) || titles.get(flat(story.title)) || '';
  return { title: title.trim(), author: GREEK.test(story.author || '') ? '' : authors.get(who) || '' };
}

/** A chapter's name over its pages: “Book 3” of the Iliad is ΙΛΙΑΣ Γ. '' if there is nothing Greek to say. */
export function greekHead(title, chapter, number) {
  if (chapter && GREEK.test(chapter)) return chapter;
  const m = (chapter || '').match(/^(?:book|buch|livre|liber|libro)\s+(\d+|[ivxlc]+)\b\.?$/i);
  const n = m ? +m[1] || roman(m[1]) : 0;
  return title && n ? `${title} ${/^Ἰλιάς|^Ὀδύσσεια/.test(title) ? LETTERS[n - 1] || n : number(n)}` : title;
}
