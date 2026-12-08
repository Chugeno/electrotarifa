#!/usr/bin/env python3
"""
Motor de normalización y generación de candidatos de productos equivalentes.
Agrupa candidatos Tier A (Marca + MPN) y Tier B (Marca + Familia + Medidas/Specs)
respetando la regla de misma presentación (sin mezclar unidad suelta con pack/rollo).
Compatible con el esquema de product_links (uid, group_key, source) de ElectroTarifa.
"""
from __future__ import annotations

import argparse
import html
import json
import re
import sqlite3
import time
import unicodedata
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from brand_normalizer import canon_brand, extract_brand_from_product

DB_DEFAULT = Path(__file__).resolve().parent / "paternal.db"

# Alias explícitos de marcas (unifica variantes entre scrapers y brand_normalizer)
BRAND_ALIASES: Dict[str, str] = {
    "AG": "AG METALURGICA",
    "AG METALURGICA": "AG METALURGICA",
    "OSRAM": "LEDVANCE",
    "LEDVANCE": "LEDVANCE",
    "OSRAM - LEDVANCE": "LEDVANCE",
    "LEDVANCE-OSRAM": "LEDVANCE",
    "OSRAM LEDVANCE": "LEDVANCE",
    "EATON": "EATON",
    "EATON MOELLER": "EATON",
    "ELENT": "ELENT",
    "ELENT SRL": "ELENT",
    "HELLERMAN T.": "HELLERMANN",
    "HELLERMAN TYTON": "HELLERMANN",
    "HELLERMANN TYTON": "HELLERMANN",
    "HELLERMANNTYTON": "HELLERMANN",
    "HELLERMANN": "HELLERMANN",
    "GENERAL ELECTRIC": "GE",
    "GE": "GE",
    "SCHNEIDER": "SCHNEIDER",
    "SCHNEIDER ELECTRIC": "SCHNEIDER",
    "SCHNEIDER - TLM": "SCHNEIDER",
    "SCHNEIDER M.G": "SCHNEIDER",
    "SCHNEIDER MG": "SCHNEIDER",
    "CAMBRE BAUHAUS": "CAMBRE",
    "CAMBRE MODULOS": "CAMBRE",
    "CAMBRE PRODUCTOS": "CAMBRE",
    "CAMBRE SIGLO 21": "CAMBRE",
    "CAMBRE SIGLO 22": "CAMBRE",
    "JELUZ MODULOS": "JELUZ",
    "JELUZ PLATINUM": "JELUZ",
    "KALOP MODULOS": "KALOP",
    "KALOP PRODUCTOS": "KALOP",
    "KALOP TEKNA": "KALOP",
    "SICA LIFE": "SICA",
    "SICA PRODUCTOS": "SICA",
    "TECLASTAR PQ MODULOS": "TECLASTAR",
    "TECLASTAR PRODUCTOS": "TECLASTAR",
    "PHILIPS": "PHILIPS",
    "SIGNIFY": "PHILIPS",
    "ABB": "ABB",
    "SIEMENS": "SIEMENS",
    "GENROD": "GENROD",
    "GEN ROD": "GENROD",
    "A.E.A.": "AEA",
    "AEA": "AEA",
    "J. A.": "JA",
    "J.A.": "JA",
    "JA": "JA",
    "MEGA RED": "MEGARED",
    "MEGARED": "MEGARED",
    "M.H.": "MH",
    "MH": "MH",
    "SPOTSLINE": "SPOTSLINE",
    "SPOTS LINE": "SPOTSLINE",
    "X-28": "X28",
    "X 28": "X28",
    "X28": "X28",
    "ZOLODA": "ZOLODA",
    "BAW": "BAW",
    "SAMET": "SAMET",
    "LCT": "LCT",
    "DAISA": "DAISA",
    "CONEXTUBE": "CONEXTUBE",
    "MACROLED": "MACROLED",
    "TACSA": "TACSA",
    "RICHI": "RICHI",
    "STECK": "STECK",
    "CHINT": "CHINT",
    "ELIBET": "ELIBET",
    "TEKOX": "TEKOX",
    "TREFILCON": "TREFILCON",
    "ARGENPLAS": "ARGENPLAS",
    "ACERTUBO": "ACERTUBO",
    "GABEXEL": "GABEXEL",
    "COMMAX": "COMMAX",
    "ABROND": "ABROND",
    "SCAME": "SCAME",
    "LEFKAS": "LEFKAS",
    "FERROLUX": "FERROLUX",
    "BRINNA": "BRINNA",
    "CONFLEX": "CONFLEX",
    "PRYSMIAN": "PRYSMIAN",
    "IMSA": "IMSA",
    "FONSECA": "FONSECA",
    "INDUSTRIAS SICA": "SICA",
    "MILWAUKEE": "MILWAUKEE",
    "JADEVER": "JADEVER",
    "TOTAL": "TOTAL",
    "STANLEY": "STANLEY",
    "TRAMONTINA": "TRAMONTINA",
    "3M": "3M",
    "INTERELEC": "INTERELEC",
    "CANDIL": "CANDIL",
    "ALIC": "ALIC",
    "EXULTT": "EXULTT",
    "PLASTICOS INBI": "PLASTICOS INBI",
    "VEFBEN": "VEFBEN",
    "DELTA": "DELTA",
    "MAR": "MAR",
    "TEA": "TEA",
}

GENERIC_BRANDS = {"", "VARIOS", "GENERICO", "GENÉRICO", "IMPORTADO", "NORMALIZADO", "SIN MARCA", "ELECTROCITY"}

KNOWN_BRAND_TOKENS = sorted(
    {k for k in BRAND_ALIASES.values() if len(k) >= 3},
    key=len,
    reverse=True,
)

BRAND_PREFIXES = (
    "CAMBRE ",
    "JELUZ ",
    "KALOP ",
    "SICA ",
    "TECLASTAR ",
    "SCHNEIDER ",
)

# Equivalencias nominales eléctricas en Argentina (pulgadas -> mm aceptados)
INCH_NOMINAL_ELECTRIC_MM: Dict[str, Tuple[float, ...]] = {
    "1/2": (12.7, 13.0, 16.0),
    "5/8": (15.875, 16.0),
    "3/4": (19.0, 19.05, 20.0),
    "7/8": (22.0, 22.225),
    "1": (25.0, 25.4),
    "1 1/4": (31.75, 32.0),
    "1 1/2": (38.0, 38.1, 40.0),
    "2": (50.0, 50.8),
    "2 1/2": (63.0, 63.5),
    "3": (75.0, 76.2),
    "4": (100.0, 101.6),
}

CONDUIT_FAMILIES = {
    "cano",
    "curva",
    "conector_union",
    "grampa_abrazadera",
    "prensacable",
    "caja_embutir",
    "caja_pase",
}

INCH_FRACTION_VALUES: Dict[str, float] = {
    "1/4": 0.25,
    "3/8": 0.375,
    "1/2": 0.5,
    "5/8": 0.625,
    "3/4": 0.75,
    "7/8": 0.875,
    "1": 1.0,
    "1 1/4": 1.25,
    "1 1/2": 1.5,
    "2": 2.0,
    "2 1/2": 2.5,
    "3": 3.0,
    "4": 4.0,
}

# Familias que requieren coincidencia estricta de dimensiones cuando hay Tier B
DIM_REQUIRED_FAMILIES = {
    "caja_pase",
    "caja_embutir",
    "gabinete",
    "cablecanal",
    "cano",
    "curva",
    "conector_union",
    "grampa_abrazadera",
    "bandeja",
    "precinto",
    "prensacable",
    "jabalina",
    "herramienta_pinza",
    "destornillador",
    "cinta",
}

NUMERIC_SKU_BRANDS = {
    "CAMBRE", "GENROD", "JELUZ", "SICA", "ZOLODA", "DAISA", "TEKOX", "ELIBET", "CONEXTUBE", "LEDVANCE"
}

MPN_STOPWORDS = {
    "220V", "230V", "240V", "110V", "380V", "400V", "12V", "24V", "48V", "36V",
    "100W", "200W", "300W", "500W", "1000W", "1200W", "1500W", "2000W",
    "LSOH", "XLPE", "PVC", "DIN", "LED", "SMD", "COB", "RGB", "WIFI", "USB",
    "IP20", "IP40", "IP44", "IP54", "IP55", "IP65", "IP66", "IP67", "IP68",
    "IK07", "IK08", "IK10", "CAT5", "CAT5E", "CAT6", "CAT6A",
    "GU10", "E27", "E14", "E40", "G13", "G9", "GU53", "MR16", "AR111", "PAR30", "PAR38",
    "RJ45", "RJ11", "RJ12", "HDMI", "VGA", "SATA", "BNC",
    "1NA", "1NC", "2NA", "2NC", "1NA1NC", "1P", "2P", "3P", "4P",
    "1X10A", "1X16A", "1X20A", "1X25A", "1X32A", "1X40A", "1X50A", "1X63A",
    "2X10A", "2X16A", "2X20A", "2X25A", "2X32A", "2X40A", "2X50A", "2X63A",
    "3X10A", "3X16A", "3X20A", "3X25A", "3X32A", "3X40A", "3X50A", "3X63A",
    "4X10A", "4X16A", "4X20A", "4X25A", "4X32A", "4X40A", "4X50A", "4X63A",
    "30MA", "300MA", "100MA", "3KA", "45KA", "6KA", "10KA", "15KA",
    "BLANCO", "BLANCA", "NEGRO", "NEGRA", "GRIS", "ROJO", "ROJA", "AZUL",
    "VERDE", "AMARILLO", "MARRON", "CELESTE", "ALUMINIO", "CROMO", "ACERO",
    "CHAMPAGNE", "PLATINUM", "VERONA", "BAUHAUS", "SIGLO", "XXII", "XXI",
    "UNIPOLAR", "BIPOLAR", "TRIPOLAR", "TETRAPOLAR", "MONOFASICO", "TRIFASICO",
    "UNID", "PACK", "COMBO", "OFERTA", "ROLLO", "METRO", "METROS", "MTS", "CAJA",
    "MODULO", "MODULOS", "TOMA", "PUNTO", "TAPA", "BASTIDOR", "TERMICA",
    "INTERRUPTOR", "DIFERENCIAL", "CONTACTOR", "GABINETE", "ESTANCO", "CABLE",
    "SUBTERRANEO", "TALLER", "FLEXIBLE", "PREENSAMBLADO", "PRECINTOS", "PRECINTO",
    "CABLECANAL", "BANDEJA", "CURVA", "CANO", "CAÑO", "ABRAZADERA", "GRAMPA",
    "TERMINAL", "BORNERA", "REGLETA", "PRENSACABLE", "JABALINA", "PINZA", "ALICATE",
    "DESTORNILLADOR", "SENSOR", "CAMPANA", "TORTUGA", "PANEL", "APLIQUE", "LAMPARA",
    "REFLECTOR", "TUBO", "CINTA", "AISLANTE", "ZAPATILLA", "PROLONGADOR",
    "CHAPA", "HIERRO", "PLASTICO", "GALVANIZADO", "ZINCADO", "ZINCADA",
    "CONECTOR", "UNION", "REDUCCION", "MENSULA", "SOPORTE", "RIEL",
    "UNIVERSAL", "NORMALIZADO", "REFORZADA", "REFORZADO", "LIVIANA", "LIVIANO",
    "PESADA", "PESADO", "SEMIPESADO", "EXTERIOR", "INTERIOR", "EMBUTIR", "SOBREPONER",
    "CUADRADO", "CUADRADA", "REDONDA", "REDONDO", "RECTANGULAR", "OCTOGONAL",
    "PULG", "PULGADAS", "PULGADA", "MM2", "CM", "MM", "MTS", "X100", "X50", "X20", "X10",
    "10X10", "15X15", "20X20", "30X30", "20X10", "14X7", "18X21", "27X30",
    "1000V", "600V", "500V", "50HZ", "60HZ", "220VCA", "24VCA", "24VCC",
    "CURVA", "CLASE", "TIPO", "SERIE", "LINEA", "PARA", "CON", "SIN", "POR",
    "IRAM", "IEC", "CERTIFICADO", "NORMALIZADA", "AUTONIVELANTE",
}

UNIT_TOKEN_RE = re.compile(
    r"^(?:"
    r"\d+(?:[.,]\d+)?(?:W|V|VA|VCA|VCC|VAC|VDC|A|MA|KA|K|MM|MM2|CM|M|MT|MTS|HZ|LM|KG|GR|ML|L|P|POL|MOD|UN|UNID|PZ|X\d+)"
    r"|\d+X\d+(?:X\d+)?(?:MM|CM|M|MM2|A)?"
    r"|\d+(?:TOMA|TOMAS|PUNTO|PUNTOS|BOCA|BOCAS|MOD|MODS|MODULO|MODULOS|CABLE|CABLES|LED|LEDS|POLO|POLOS|CH|PCH|TECLA|TECLAS|VIA|VIAS|PAR|PARES|B|M|P)"
    r"|X\d+"
    r"|IP\d+|IK\d+|CAT\d+[A-Z]?|CH\d+|PG\d+|NH\d+"
    r"|GU\d+|G\d+|E\d+|MR\d+|AR\d+|PAR\d+|T\d+"
    r")$"
)

UNIT_AFTER_NUM_RE = re.compile(
    r"^\s*(?:W|MM|MM2|CM|M|MT|MTS|METROS|V|VCA|VCC|VAC|VDC|K|A|MA|KA|LM|HZ|KG|GR|MOD|MODS|MODULOS|BOCAS|PULG|PULGADAS|TOMA|TOMAS|CABLES)\b"
)
PREFIX_BEFORE_NUM_RE = re.compile(r"(?:IP|IK|X|DESDE|HASTA|DE|A)\s*$")

STOPWORDS_NAME = {
    "DE", "LA", "EL", "LOS", "LAS", "PARA", "P", "C", "S", "CON", "SIN", "EN",
    "POR", "X", "Y", "O", "A", "UN", "UNA", "DEL", "AL", "N", "NO", "TIPO",
    "LINEA", "SERIE", "MODELO", "CODIGO", "MARCA", "ART", "REF", "IND",
    "ARG", "ARGENTINA", "ORIGINAL", "NUEVO", "NUEVA", "COMPLETO", "COMPLETA",
    "ARMADO", "ARMADA", "UNIVERSAL", "ELECTRICO", "ELECTRICA", "UNID", "UNIDADES",
}

COLOR_MAP = {
    "BLANCO": "blanco", "BLANCA": "blanco", "BCO": "blanco", "BCA": "blanco",
    "NEGRO": "negro", "NEGRA": "negro", "NGO": "negro", "NGA": "negro",
    "GRIS": "gris", "GRAFITO": "gris",
    "ROJO": "rojo", "ROJA": "rojo",
    "AZUL": "azul",
    "VERDE": "verde",
    "AMARILLO": "amarillo", "AMARILLA": "amarillo",
    "VERDE/AMARILLO": "verde_amarillo", "VERDE AMARILLO": "verde_amarillo", "V/A": "verde_amarillo", "VA": "verde_amarillo",
    "MARRON": "marron", "MARRÓN": "marron",
    "CELESTE": "celeste",
    "NARANJA": "naranja",
    "CHAMPAGNE": "champagne", "CHAMPAN": "champagne",
    "ALUMINIO": "aluminio", "PLATA": "plata", "CROMO": "cromo",
    "BEIGE": "beige", "MARFIL": "marfil", "ACERO": "acero", "BRONCE": "bronce",
    "FUME": "fume", "FUMÉ": "fume", "TRANSPARENTE": "transparente",
}

SERIES_PATTERNS: List[Tuple[str, re.Pattern]] = [
    ("siglo_xxii", re.compile(r"\bsiglo\s*(?:xxii|22)\b")),
    ("siglo_xxi", re.compile(r"\bsiglo\s*(?:xxi|21)\b")),
    ("bauhaus", re.compile(r"\bbauhaus\b")),
    ("verona", re.compile(r"\bverona\b")),
    ("platinum", re.compile(r"\bplatinum\b")),
    ("mito", re.compile(r"\bmito\b")),
    ("cristal", re.compile(r"\bcristal\b")),
    ("arte", re.compile(r"\bserie\s+arte\b|\btapa\s+arte\b")),
    ("tekna", re.compile(r"\btekna\b")),
    ("zenith", re.compile(r"\bzenith\b")),
    ("miluz", re.compile(r"\bmiluz\b")),
    ("roda", re.compile(r"\broda\b")),
    ("sica_life", re.compile(r"\bsica\s+life\b|\blife\b")),
    ("afumex", re.compile(r"\bafumex\b|\blsoh\b")),
    ("sintex", re.compile(r"\bsintex\b")),
    ("smarttray", re.compile(r"\bsmart\s*tray\b|\bsmarttray\b")),
    ("q_energy", re.compile(r"\bq[\s\-]?energy\b")),
    ("tesys", re.compile(r"\btesys\b")),
    ("acti9", re.compile(r"\bacti\s*9\b")),
    ("easy9", re.compile(r"\beasy\s*9\b")),
    ("packout", re.compile(r"\bpackout\b")),
]


@dataclass
class ProductFeat:
    uid: str
    provider: str
    sku: str
    raw_name: str
    clean_name: str
    price: float
    is_in_stock: int
    brand_norm: str
    sell_unit: str
    pack_qty: int
    is_variable_multi: bool = False
    mpns: Set[Tuple[str, str]] = field(default_factory=set)  # (norm_code, source)
    family: str = "other"
    dims_multi_mm: Optional[Tuple[float, ...]] = None
    dims_multi_unit: str = ""
    dims_single_mm: Set[float] = field(default_factory=set)
    dims_single_units: Set[str] = field(default_factory=set)
    dims_inch_labels: Set[str] = field(default_factory=set)
    specs: Dict[str, Any] = field(default_factory=dict)
    tokens: Set[str] = field(default_factory=set)


def strip_accents(text: str) -> str:
    nfkd = unicodedata.normalize("NFKD", text)
    return "".join(ch for ch in nfkd if not unicodedata.combining(ch))


def clean_text(raw: str) -> str:
    s = html.unescape(raw or "")
    s = s.replace("×", "x").replace("✕", "x").replace("″", '"').replace("”", '"').replace("“", '"').replace("''", '"')
    s = strip_accents(s).upper()
    s = re.sub(r"\s+", " ", s).strip()
    return s


def strip_html(raw: str) -> str:
    txt = html.unescape(raw or "")
    txt = re.sub(r"<[^>]+>", " ", txt)
    txt = txt.replace("×", "x").replace("✕", "x")
    txt = strip_accents(txt).upper()
    return re.sub(r"\s+", " ", txt).strip()


def normalize_brand(raw_brand: str, clean_name: str) -> str:
    b = strip_accents(canon_brand(raw_brand or "")).upper()
    b = re.sub(r"\s+", " ", b).strip()
    if b in GENERIC_BRANDS:
        b = ""
    if b:
        if b in BRAND_ALIASES:
            return BRAND_ALIASES[b]
        for pref in BRAND_PREFIXES:
            if b.startswith(pref):
                return pref.strip()
        return b

    # Fallback: buscar marca conocida en el nombre como palabra completa
    for kb in KNOWN_BRAND_TOKENS:
        if len(kb) <= 2:
            continue
        if re.search(rf"(?<![A-Z0-9]){re.escape(kb)}(?![A-Z0-9])", clean_name):
            return BRAND_ALIASES.get(kb, kb)
    return ""


def extract_brand(row: sqlite3.Row, clean_name: str) -> str:
    b = (row["brand"] or "").strip()
    if not b and row["attributes_json"] and row["attributes_json"] != "[]":
        try:
            for a in json.loads(row["attributes_json"]):
                if (a.get("name") or "").strip().lower() == "marca":
                    terms = a.get("terms") or []
                    if terms:
                        b = (terms[0].get("name") or "").strip()
                        if b:
                            break
        except Exception:
            pass
    if not b:
        b = extract_brand_from_product(
            row["name"] or "",
            row["categories_text"] or "",
            row["short_description"] or "",
            row["description"] or "",
            "",
        )
    return normalize_brand(b, clean_name)


def classify_family(clean_name: str, categories_text: str) -> str:
    n = clean_name
    c = strip_accents(html.unescape(categories_text or "")).upper()

    # Accesorios de cable / canalización (antes de "CABLE" para evitar "BORNERA PARA CONDUCTOR" o "CABLECANAL")
    if "CABLECANAL" in n or "CABLE CANAL" in n:
        return "cablecanal"
    if "PRENSACABLE" in n or "PRENSACANO" in n:
        return "prensacable"
    if re.search(r"\bBORNERA\b|\bREGLETA\b|\bBLOQUE\b", n):
        return "bornera_regleta"
    if re.search(r"\bTERMINAL\b|\bPUNTERA\b", n):
        return "terminal"
    if re.search(r"\bBANDEJA\b|\bPORTACABLE|\bESCALERA\s+PORTA", n):
        if re.search(r"\bTAPA\b", n):
            return "tapa_bandeja"
        if re.search(r"\bGRAMPA\b|\bSOPORTE\b|\bMENSULA\b|\bESLABON\b|\bUNION\b|\bCURVA\b|\bREDUCCION\b", n):
            return "accesorio_bandeja"
        return "bandeja"

    # Cables
    if re.search(r"\bCABLE\b|\bCONDUCTOR\b", n) and "VIDEO CABLE" not in n:
        if "TALLER" in n or "TPR" in n:
            return "cable_taller"
        if "SUBTERRANEO" in n or "SINTENAX" in n or "AFUMEX" in n or "RETENAX" in n:
            return "cable_subterraneo"
        if "PREENSAMBLADO" in n:
            return "cable_preensamblado"
        if "UNIPOLAR" in n or re.search(r"\b1X\d", n):
            return "cable_unipolar"
        return "cable_especial"

    # Protección y maniobra tablero
    if re.search(r"\bDIFERENCIAL\b|\bDISYUNTOR\b", n):
        return "diferencial"
    if re.search(r"\bTERMICA\b|\bTERMOMAGNETIC|\bLLAVE\s+TERM|\bINTERRUPTOR\s+TERM|\bGUARDAMOTOR\b", n):
        return "termica"
    if re.search(r"\bMINICONTACTOR\b|\bCONTACTOR\b", n):
        return "contactor"
    if re.search(r"\bRELEVO\s+TERMICO\b|\bRELE\s+TERMICO\b|\bMINIRELEVO\b", n):
        return "relevo_termico"
    if re.search(r"\bDESCARGADOR\b|\bSOBRETENSION\b", n):
        return "descargador"

    # Llaves de luz y módulos (y accesorios de cajas antes que caja_embutir)
    if re.search(r"\bLLAVE\s+(?:DE\s+LUZ\s+)?ARMADA\b|\bARMADA\b.*\b(?:PUNTO|TOMA)\b", n):
        return "llave_armada"
    if re.search(r"\bCONECTOR\b|\bUNION\b|\bCUPLA\b|\bBOQUILLA\b", n) and (
        "CANO" in n or "ROSCA" in n or "BANDEJA" in n or "R.E" in n or "RIGID" in n
        or "DAISA" in n or "GENROD" in n or "CONEXTUBE" in n or "SAMET" in n or "TUBO" in n or "CAJA" in n
    ):
        return "conector_union"
    if re.search(r"\bJUNTA\b|\bTAPON\b", n) and "CAJA" in n:
        return "accesorio_caja"
    if re.search(r"\bBASTIDOR\b", n) and not re.search(r"\bTAPA\b", n):
        return "bastidor"
    if re.search(r"\bTAPA\b", n) and (not re.search(r"\bCAJA\b", n) or re.search(r"^(?:TAPA\b).*\b(?:P/|PARA)\s*CAJA\b", n)):
        return "tapa"
    if re.search(r"\bMODULO\b|\bMOD\.", n):
        if "TOMA" in n:
            return "modulo_toma"
        if "PUNTO" in n or "INTERRUPTOR" in n or "CONMUTADOR" in n or "PULSADOR" in n:
            return "modulo_punto"
        return "modulo_otro"
    if re.search(r"\bTOMA\s+3P|\bTOMACORRIENTE\b", n) and "PROLONGADOR" not in n and "ZAPATILLA" not in n:
        return "modulo_toma"

    # Cajas y gabinetes
    if re.search(r"\bGABINETE\b", n):
        return "gabinete"
    if re.search(r"\bCAJA\b", n):
        if re.search(r"\bPASE\b|\bDERIVACION\b|\bESTANCA\b", n):
            return "caja_pase"
        if re.search(r"\bEMBUTIR\b|\bRECTANGULAR\b|\bOCTOGONAL\b|\bMIGNON\b|\bEXTERIOR\b|\bINTERIOR\b|\bDIN\b|\bMODULO", n):
            return "caja_embutir"
        return "caja_embutir"

    # Canalización restante
    if re.search(r"\bCURVA\b", n) and not re.search(r"\bTERMICA\b|\bCURVA\s+[BCD]\b", n):
        return "curva"
    if re.search(r"\bCANO\b|\bTUBO\s+(?:DE\s+)?(?:PVC|HIERRO|ACERO|CORRUGADO|RIGIDO)", n):
        return "cano"
    if re.search(r"\bGRAMPA\b|\bABRAZADERA\b|\bMEDIA\s+OMEGA\b", n):
        return "grampa_abrazadera"

    # Ferretería y terminación
    if "PRECINTO" in n:
        return "precinto"
    if "CINTA" in n:
        return "cinta"
    if "JABALINA" in n:
        return "jabalina"

    # Iluminación
    if re.search(r"\bPANEL\s+LED\b|\bPLAFON\b", n):
        return "panel_led"
    if re.search(r"\bREFLECTOR\b|\bPROYECTOR\b", n):
        return "reflector"
    if re.search(r"\bTUBO\s+LED\b|\bTUBO\s+T8\b", n):
        return "tubo_led"
    if re.search(r"\bSPOT\b|\bAPLIQUE\b|\bTORTUGA\b|\bDICROICA\b|\bAR111\b|\bGU10\b|\bCOLGANTE\b", n):
        return "spot_aplique"
    if re.search(r"\bLAMPARA\b|\bBULBO\b|\bPERA\b|\bGOTA\b|\bVELA\b|\bGALPONERA\b", n) or ("ILUMINACION" in c and re.search(r"\b\d+\s*W\b", n)):
        return "lampara_led"

    # Herramientas y otros
    if re.search(r"\bPINZA\b|\bALICATE\b|\bCRIMPEADORA\b|\bPELACABLE\b", n):
        return "herramienta_pinza"
    if "DESTORNILLADOR" in n:
        return "destornillador"
    if "SENSOR" in n:
        return "sensor"
    if "CAMPANA" in n or "TIMBRE" in n:
        return "campana"
    if "ZAPATILLA" in n or "PROLONGADOR" in n:
        return "prolongador"

    return "other"


def extract_presentation(provider: str, sku: str, clean_name: str, family: str) -> Tuple[str, int]:
    n = clean_name
    s = (sku or "").strip().upper()

    # 1. Venta por metro
    if re.search(r"\b(?:X|POR)\s*(?:METRO|MT|MTS|M)\b|\bXMT\b|\bXM\b", n):
        return ("meter", 1)
    if provider == "Jalux" and s.endswith("/X MTS"):
        return ("meter", 1)

    # 2. Rollos / Tiras con metraje explícito
    m_roll = re.search(r"\bROLLO\s*(?:DE\s*|X\s*)?(\d+)\s*(?:M|MT|MTS|METROS)?\b", n)
    if m_roll:
        return ("roll", int(m_roll.group(1)))

    m_paq_mts = re.search(r"\b(?:PAQ\.?|PACK|TIRA)\s*(?:X\s*)?(\d+)\s*(?:M|MT|MTS|METROS)\b", n)
    if m_paq_mts:
        return ("roll", int(m_paq_mts.group(1)))

    if family.startswith("cable") or family in {"cano", "cablecanal", "cinta"}:
        m_xmts = re.search(r"\bX\s*(\d+)\s*(?:M|MT|MTS|METROS)\b", n)
        if m_xmts:
            qty = int(m_xmts.group(1))
            if qty >= 5:
                return ("roll", qty)
        if family.startswith("cable"):
            m_tail_mts = re.search(r"\b(\d{2,3})\s*(?:MTS|MT|METROS)\b", n)
            if m_tail_mts:
                return ("roll", int(m_tail_mts.group(1)))

    # 3. Packs / Cajas / Bolsas de N unidades
    m_pack = re.search(
        r"\b(?:PACK|PAQ\.?|BOLSA|CAJA|BLISTER|SET|KIT)\s*(?:DE\s*|X\s*)?(\d+)\b",
        n,
    )
    if m_pack:
        qty = int(m_pack.group(1))
        if 2 <= qty <= 5000:
            return ("pack", qty)

    m_paren = re.search(r"\(\s*X\s*(\d+)\s*\)", n)
    if m_paren:
        qty = int(m_paren.group(1))
        if 2 <= qty <= 5000:
            return ("pack", qty)

    m_x_unid = re.search(r"\bX\s*(\d+)\s*(?:UN|UNID|UNIDADES|U|PZ|PZS|PIEZAS)\b", n)
    if m_x_unid:
        qty = int(m_x_unid.group(1))
        if 2 <= qty <= 5000:
            return ("pack", qty)

    for m_x in re.finditer(r"(?<![0-9A-Z])X\s*(\d+)\b(?!\s*(?:MM|CM|M|MT|MTS|METROS|A|W|V|KA|MA|PULG|\"))", n):
        qty = int(m_x.group(1))
        if qty in {2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 24, 25, 30, 40, 50, 100, 200, 250, 500, 1000}:
            start = m_x.start()
            before = n[max(0, start - 6):start]
            if not re.search(r"\d\s*$", before):
                return ("pack", qty)

    return ("unit", 1)


def is_valid_mpn(code: str, brand_norm: str) -> bool:
    if not code or len(code) < 3:
        return False
    norm = re.sub(r"[^A-Z0-9/]", "", code.upper()).strip("/")
    if len(norm) < 3 or len(norm) > 24:
        return False
    if norm in MPN_STOPWORDS or norm.replace("/", "") in MPN_STOPWORDS:
        return False
    if UNIT_TOKEN_RE.match(norm.replace("/", "")):
        return False
    if re.match(r"^\d{1,2}/\d{1,2}$", norm):
        return False
    if re.match(r"^\d+(?:[.,]\d+)?X\d+(?:X\d+)?$", norm):
        return False
    if norm.isdigit() or re.match(r"^\d{3,6}/\d{1,3}(?:/\d{1,3})?$", norm):
        base_digits = norm.split("/")[0]
        return 4 <= len(base_digits) <= 8 and brand_norm in NUMERIC_SKU_BRANDS
    return bool(re.search(r"[A-Z]", norm) and re.search(r"\d", norm))


def extract_mpns(provider: str, sku: str, brand_norm: str, clean_name: str, clean_desc: str) -> Set[Tuple[str, str]]:
    out: Set[Tuple[str, str]] = set()
    s = strip_accents(sku or "").upper().strip()

    def add_code(raw: str, source: str) -> None:
        raw_c = raw.strip(" -/.:,;()")
        if not raw_c:
            return
        if is_valid_mpn(raw_c, brand_norm):
            norm = re.sub(r"[^A-Z0-9/]", "", raw_c).strip("/")
            if norm:
                out.add((norm, source))

    if provider == "Jalux" and s:
        # En Jeluz, Jalux usa <modelo>/<variante>/<caja UNID> (ej: 3002/13/50 UNID)
        m_jel = (
            re.match(r"^(\d{3,6}/\d{1,3}(?:-\d{1,2})?)(?:/\d+\s*(?:UNID|UN|PAQ)|/OFERTA|$)", s)
            if brand_norm == "JELUZ"
            else None
        )
        if m_jel:
            add_code(m_jel.group(1), "sku")
        else:
            base = s.split("/")[0].strip()
            add_code(base, "sku")
            if brand_norm == "CAMBRE" and re.match(r"^C\d{4,5}$", base):
                add_code(base[1:], "sku")
    elif provider in ("Adma Distribuidora", "Elec. Gallardo") and s:
        if not s.startswith(("PACK", "COMBO")):
            add_code(s, "sku")
            # Si Gallardo o Adma tiene formato base/variante-extra, preservar variante cuando corresponda
            if "/" not in s and brand_norm == "JELUZ":
                m_jel_dash = re.match(r"^(\d{3,6})-(\d{1,3})$", s)
                if m_jel_dash:
                    add_code(f"{m_jel_dash.group(1)}/{m_jel_dash.group(2)}", "sku")
    elif provider == "Electro Tucumán" and s:
        add_code(s, "sku")
        m_tuc = re.match(r"^(\d{3,6}(?:/\d{1,3})?)(?:MIT|VER|PLA|CAM|JEL|KAL|GR|AG|BAW|SICA)$", s)
        if m_tuc:
            add_code(m_tuc.group(1), "sku")

    # Desde el nombre (todos los proveedores, especialmente Electrocity y Paternal)
    for m_tok in re.finditer(r"\b([A-Z0-9][A-Z0-9\-/\.]{2,22})\b", clean_name):
        tok = m_tok.group(1)
        if re.match(r"^\d{1,2}/\d{1,2}$", tok):
            continue
        if tok.isdigit():
            after = clean_name[m_tok.end():]
            before = clean_name[max(0, m_tok.start() - 8):m_tok.start()]
            if UNIT_AFTER_NUM_RE.match(after) or PREFIX_BEFORE_NUM_RE.search(before):
                continue
        add_code(tok, "name")

    # Desde descripción de Paternal SRL (tiene modelo/código explícito)
    if provider == "Paternal SRL" and clean_desc:
        head = clean_desc[:400]
        for m in re.finditer(r"\b(?:MODELO|CODIGO|COD\.?|REF\.?)\s+([A-Z0-9][A-Z0-9\-/\.]{2,22})\b", head):
            tok = m.group(1)
            ctx_before = head[max(0, m.start() - 35):m.start()]
            if re.search(r"(?:COMPATIBLE|APTO|PARA\s+(?:EL\s+)?MODULO)\s*$", ctx_before):
                continue
            if tok.isdigit() and UNIT_AFTER_NUM_RE.match(head[m.end():]):
                continue
            add_code(tok, "desc")
        if brand_norm:
            b_pat = re.escape(brand_norm.split()[0])
            for m in re.finditer(rf"\b{b_pat}\s+([A-Z0-9][A-Z0-9\-/]{{3,20}})\b", head[:250]):
                tok = m.group(1)
                if tok.isdigit() and UNIT_AFTER_NUM_RE.match(head[m.end():]):
                    continue
                add_code(tok, "desc")
            for m in re.finditer(rf"\b([A-Z0-9][A-Z0-9\-/]{{3,20}})\s+DE\s+(?:LA\s+MARCA\s+)?{b_pat}\b", head[:250]):
                tok = m.group(1)
                if tok.isdigit() and UNIT_AFTER_NUM_RE.match(head[m.end():]):
                    continue
                add_code(tok, "desc")

    return out


def extract_dims(
    clean_name: str, family: str, provider: str
) -> Tuple[Optional[Tuple[float, ...]], str, Set[float], Set[str], Set[str]]:
    """
    Extrae:
      - dims_multi_mm: tupla ordenada en mm para medidas 2D/3D
      - dims_multi_unit: unidad detectada ('mm', 'cm', 'm')
      - dims_single_mm: set de medidas lineales en mm
      - dims_single_units: unidades detectadas ('mm', 'cm', 'm', 'inch')
      - dims_inch_labels: etiquetas en pulgadas detectadas
    """
    n = clean_name
    multi_mm: Optional[Tuple[float, ...]] = None
    multi_unit = ""
    single_mm: Set[float] = set()
    single_units: Set[str] = set()
    inch_labels: Set[str] = set()

    m3 = re.search(
        r"\b(\d+(?:[.,]\d+)?)\s*X\s*(\d+(?:[.,]\d+)?)\s*X\s*(\d+(?:[.,]\d+)?)\s*(MM|CM|M|MTS)?\b",
        n,
    )
    if m3:
        vals = [float(m3.group(i).replace(",", ".")) for i in (1, 2, 3)]
        unit = m3.group(4) or ""
        mult = 1.0
        if unit == "CM":
            mult = 10.0
            multi_unit = "cm"
        elif unit in ("M", "MTS"):
            mult = 1000.0
            multi_unit = "m"
        elif unit == "MM":
            multi_unit = "mm"
        else:
            if family in {"caja_pase", "caja_embutir", "gabinete"}:
                if max(vals) <= 80:
                    mult = 10.0
                    multi_unit = "cm"
                else:
                    multi_unit = "mm"
            else:
                multi_unit = "mm"
        multi_mm = tuple(sorted(round(v * mult, 2) for v in vals))

    if multi_mm is None:
        for m2 in re.finditer(
            r"\b(\d+(?:[.,]\d+)?)\s*X\s*(\d+(?:[.,]\d+)?)\s*(MM|CM|M|MTS)?\b(?![\d]*\s*(?:A|MA|KA|MM2))",
            n,
        ):
            v1 = float(m2.group(1).replace(",", "."))
            v2 = float(m2.group(2).replace(",", "."))
            unit = m2.group(3) or ""
            if family.startswith("cable") or (v1 <= 6 and not unit):
                continue
            if not unit and family not in {"caja_pase", "caja_embutir", "gabinete", "cablecanal", "precinto", "bandeja"}:
                continue
            mult = 1.0
            if unit == "CM":
                mult = 10.0
                multi_unit = "cm"
            elif unit in ("M", "MTS"):
                mult = 1000.0
                multi_unit = "m"
            elif unit == "MM":
                multi_unit = "mm"
            else:
                if family in {"caja_pase", "caja_embutir", "gabinete"}:
                    if max(v1, v2) <= 80:
                        mult = 10.0
                        multi_unit = "cm"
                    else:
                        multi_unit = "mm"
                else:
                    multi_unit = "mm"
            multi_mm = tuple(sorted([round(v1 * mult, 2), round(v2 * mult, 2)]))
            break

    for m_mm in re.finditer(r"\b(\d+(?:[.,]\d+)?)\s*MM\b(?!\s*2)", n):
        if not family.startswith("cable"):
            val = float(m_mm.group(1).replace(",", "."))
            single_mm.add(round(val, 2))
            single_units.add("mm")

    for m_cm in re.finditer(r"\b(\d+(?:[.,]\d+)?)\s*CM\b", n):
        val = float(m_cm.group(1).replace(",", ".")) * 10.0
        single_mm.add(round(val, 2))
        single_units.add("cm")

    if family in {"jabalina", "bandeja", "tapa_bandeja", "prolongador"}:
        for m_m in re.finditer(r"\b(\d+(?:[.,]\d+)?)\s*(?:M|MT|MTS|METROS)\b", n):
            val = float(m_m.group(1).replace(",", ".")) * 1000.0
            if val <= 10000:
                single_mm.add(round(val, 2))
                single_units.add("m")

    n_inch = re.sub(r"\b(1|2)(1/[24])\b", r"\1 \2", n)
    for m_in in re.finditer(
        r"\b(1\s+1/2|1\s+1/4|2\s+1/2|\d+/\d+)\s*(?:\"|PULGADAS|PULGADA|PULG\.?|P(?=\s|$|\b))"
        r"|\b(\d+(?:[.,]\d+)?)\s*(?:\"|PULGADAS|PULGADA|PULG\.?)\b",
        n_inch,
    ):
        tok_raw = m_in.group(1) or m_in.group(2)
        tok = re.sub(r"\s+", " ", tok_raw.replace(",", ".")).strip()
        if tok in INCH_FRACTION_VALUES:
            inches = INCH_FRACTION_VALUES[tok]
            inch_labels.add(tok)
            single_mm.add(round(inches * 25.4, 2))
            single_units.add("inch")
            if family in CONDUIT_FAMILIES and tok in INCH_NOMINAL_ELECTRIC_MM:
                for eq_mm in INCH_NOMINAL_ELECTRIC_MM[tok]:
                    single_mm.add(eq_mm)
        else:
            try:
                inches = float(tok)
                if 0.2 <= inches <= 40:
                    inch_labels.add(tok)
                    single_mm.add(round(inches * 25.4, 2))
                    single_units.add("inch")
            except ValueError:
                pass

    if family in CONDUIT_FAMILIES or family == "jabalina":
        for m_hy in re.finditer(r"\b(1|3|5|7)-(2|4|8)\b", n_inch):
            frac = f"{m_hy.group(1)}/{m_hy.group(2)}"
            if frac in INCH_FRACTION_VALUES:
                inch_labels.add(frac)
                single_mm.add(round(INCH_FRACTION_VALUES[frac] * 25.4, 2))
                single_units.add("inch")
                if frac in INCH_NOMINAL_ELECTRIC_MM:
                    for eq_mm in INCH_NOMINAL_ELECTRIC_MM[frac]:
                        single_mm.add(eq_mm)
        for m_fr in re.finditer(r"\b(1\s+1/2|1\s+1/4|2\s+1/2|1/2|5/8|3/4|7/8|1/4|3/8)\b", n_inch):
            frac = re.sub(r"\s+", " ", m_fr.group(1))
            if frac in INCH_FRACTION_VALUES:
                inch_labels.add(frac)
                single_mm.add(round(INCH_FRACTION_VALUES[frac] * 25.4, 2))
                single_units.add("inch")
                if frac in INCH_NOMINAL_ELECTRIC_MM:
                    for eq_mm in INCH_NOMINAL_ELECTRIC_MM[frac]:
                        single_mm.add(eq_mm)

    return multi_mm, multi_unit, single_mm, single_units, inch_labels


def dims_match(f1: ProductFeat, f2: ProductFeat) -> Tuple[bool, bool]:
    if f1.dims_multi_mm is not None and f2.dims_multi_mm is not None:
        d1, d2 = f1.dims_multi_mm, f2.dims_multi_mm
        if len(d1) != len(d2):
            return (False, False)
        for a, b in zip(d1, d2):
            tol = max(1.5, max(a, b) * 0.03)
            if abs(a - b) > tol:
                return (False, False)
        via_conv = bool(f1.dims_multi_unit and f2.dims_multi_unit and f1.dims_multi_unit != f2.dims_multi_unit)
        return (True, via_conv)

    if f1.dims_single_mm and f2.dims_single_mm:
        for a in f1.dims_single_mm:
            for b in f2.dims_single_mm:
                tol = max(1.0, max(a, b) * 0.03)
                if abs(a - b) <= tol:
                    via_conv = bool(
                        f1.dims_single_units
                        and f2.dims_single_units
                        and f1.dims_single_units.isdisjoint(f2.dims_single_units)
                    )
                    return (True, via_conv)
        return (False, False)

    return (True, False)


def extract_specs(clean_name: str, family: str) -> Dict[str, Any]:
    n = clean_name
    specs: Dict[str, Any] = {}

    if family.startswith("cable"):
        m_sec = re.search(r"\b([1-7])\s*X\s*(\d+(?:[.,]\d+)?)\s*(?:MM2?|MM\b)?", n)
        if m_sec:
            cond = int(m_sec.group(1))
            sec = float(m_sec.group(2).replace(",", "."))
            specs["cable_section"] = (cond, sec)
        else:
            m_u = re.search(r"\b(\d+(?:[.,]\d+)?)\s*(?:MM2|MM)\b", n)
            if m_u:
                sec = float(m_u.group(1).replace(",", "."))
                specs["cable_section"] = (1 if family == "cable_unipolar" else 0, sec)

    m_pa = re.search(r"\b([1-4])\s*X\s*(\d+(?:[.,]\d+)?)\s*A\b", n)
    if m_pa:
        specs["poles"] = int(m_pa.group(1))
        specs["amperage"] = float(m_pa.group(2).replace(",", "."))
    else:
        if re.search(r"\bUNIPOLAR\b|\b1P\b", n):
            specs["poles"] = 1
        elif re.search(r"\bBIPOLAR\b|\b2P\b", n):
            specs["poles"] = 2
        elif re.search(r"\bTRIPOLAR\b|\b3P\b", n):
            specs["poles"] = 3
        elif re.search(r"\bTETRAPOLAR\b|\b4P\b", n):
            specs["poles"] = 4

        m_a = re.search(r"\b(\d+(?:[.,]\d+)?)\s*A\b", n)
        if m_a:
            specs["amperage"] = float(m_a.group(1).replace(",", "."))

    m_ma = re.search(r"\b(10|30|100|300|500)\s*MA\b", n)
    if m_ma:
        specs["sensitivity_ma"] = int(m_ma.group(1))

    m_ka = re.search(r"\b(\d+(?:[.,]\d+)?)\s*KA\b", n)
    if m_ka:
        ka_val = float(m_ka.group(1).replace(",", "."))
        if ka_val == 45.0:
            ka_val = 4.5
        specs["ka"] = ka_val

    m_curva = re.search(r"\bCURVA\s+([BCD])\b", n)
    if m_curva:
        specs["trip_curve"] = m_curva.group(1)

    m_w = re.search(r"\b(\d+(?:[.,]\d+)?)\s*W\b", n)
    if m_w:
        specs["watts"] = float(m_w.group(1).replace(",", "."))

    m_v = re.search(r"\b(12|24|36|48|110|220|230|240|380|400|1000)\s*(?:V|VCA|VCC|VAC|VDC)\b", n)
    if m_v:
        v = int(m_v.group(1))
        if v in (220, 230, 240):
            v = 220
        elif v in (380, 400):
            v = 380
        specs["voltage"] = v

    if re.search(r"\bCALID[AO]\b|\b3000\s*K\b|\b2700\s*K\b", n):
        specs["light_tone"] = "calida"
    elif re.search(r"\bNEUTR[AO]\b|\b4000\s*K\b|\b4500\s*K\b", n):
        specs["light_tone"] = "neutra"
    elif re.search(r"\bFRI[AO]\b|\b6000\s*K\b|\b6500\s*K\b|\bLUZ\s+DIA\b", n):
        specs["light_tone"] = "fria"

    m_mod = re.search(r"\b(\d+)\s*(?:MOD|MODS|MOD\.|MODULOS|BOCAS|POLOS)\b", n)
    if m_mod and family in {"caja_embutir", "gabinete", "tapa", "bastidor"}:
        specs["modules_din"] = int(m_mod.group(1))

    m_ip = re.search(r"\bIP\s*(\d{2})\b", n)
    if m_ip:
        specs["ip"] = f"IP{m_ip.group(1)}"

    for s_name, s_pat in SERIES_PATTERNS:
        if s_pat.search(n):
            specs["series"] = s_name
            break

    if re.search(r"\bVERDE\s*[/\-]?\s*AMARILLO\b|\bV/A\b", n):
        specs["color"] = "verde_amarillo"
    elif re.search(r"\bBLANC[OA]\b.*\bMARCO\s+NEGR[OA]\b|\b(?:BCO|BLANCO)\s*[/\-]\s*(?:NGR|NEGRO)\b", n):
        specs["color"] = "blanco_negro"
    elif re.search(r"\b(?:BCO|BLANCO)\s*[/\-]\s*(?:BCO|BLANCO)\b", n):
        specs["color"] = "blanco"
    elif re.search(r"\b(?:BCO|BLANCO)\s*[/\-]\s*(?:PLT|PLATA)\b|\bBLANC[OA]\b.*\bPLATA\b", n):
        specs["color"] = "blanco_plata"
    elif re.search(r"\b(?:NGR|NEGRO)\s*[/\-]\s*(?:NGR|NEGRO)\b", n):
        specs["color"] = "negro"
    else:
        for c_key, c_val in COLOR_MAP.items():
            if len(c_key) <= 2:
                continue
            if re.search(rf"\b{re.escape(c_key)}\b", n):
                specs["color"] = c_val
                break

    if re.search(r"\bINTERIOR\b", n) and not re.search(r"\bEXTERIOR\b", n):
        specs["mounting"] = "interior"
    elif re.search(r"\bEXTERIOR\b", n) and not re.search(r"\bINTERIOR\b", n):
        specs["mounting"] = "exterior"
    elif re.search(r"\bEMBUTIR\b|\bEMB\b", n) and not re.search(r"\bSOBREPONER\b|\bSUPERFICIE\b", n):
        specs["mounting"] = "embutir"
    elif re.search(r"\bSOBREPONER\b|\bSUPERFICIE\b", n) and not re.search(r"\bEMBUTIR\b", n):
        specs["mounting"] = "sobreponer"

    if re.search(r"\bSEMIPESAD[AO]\b", n):
        specs["gauge"] = "semipesada"
    elif re.search(r"\bPESAD[AO]\b", n):
        specs["gauge"] = "pesada"
    elif re.search(r"\bLIVIAN[AO]\b", n):
        specs["gauge"] = "liviana"

    if re.search(r"\b90\s*°|\b90\s*GRADOS\b", n):
        specs["angle"] = "90"
    elif re.search(r"\b45\s*°|\b45\s*GRADOS\b", n):
        specs["angle"] = "45"

    if re.search(r"\bC\s*/\s*ADH|\bCON\s+ADHESIVO\b", n):
        specs["adhesive"] = "with_adh"
    elif re.search(r"\bS\s*/\s*ADH|\bSIN\s+ADHESIVO\b", n):
        specs["adhesive"] = "no_adh"

    if family in {"bornera_regleta"}:
        if "DOBLE PISO" in n:
            specs["sub_variant"] = "doble_piso"
        elif "SECCIONABLE" in n:
            specs["sub_variant"] = "seccionable"
        elif "FUSIBLE" in n:
            specs["sub_variant"] = "portafusible"
        elif "TIERRA" in n or "P/T" in n:
            specs["sub_variant"] = "tierra"

    if family in {"cano", "curva", "caja_pase", "caja_embutir", "conector_union", "gabinete"}:
        if re.search(r"\bPVC\b|\bPLASTIC[AO]\b", n):
            specs["material"] = "pvc"
        elif re.search(r"\bALUMINIO\b", n):
            specs["material"] = "aluminio"
        elif re.search(r"\bHIERRO\b|\bCHAPA\b|\bACERO\b|\bMETALIC[AO]\b", n):
            specs["material"] = "metal"

    return specs


def informative_tokens(clean_name: str, brand_norm: str) -> Set[str]:
    b_words = set(brand_norm.split()) if brand_norm else set()
    toks = set()
    for t in re.findall(r"[A-Z0-9]+", clean_name):
        if len(t) <= 1 or t in STOPWORDS_NAME or t in b_words:
            continue
        toks.add(t)
    return toks


def build_features(db_path: Path) -> Tuple[List[ProductFeat], Dict[str, Any]]:
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    rows = conn.execute(
        """
        SELECT uid, provider, sku, brand, name, type, price, price_range_min, price_range_max,
               is_in_stock, attributes_json, short_description, description, categories_text
        FROM products
        """
    ).fetchall()
    conn.close()

    feats: List[ProductFeat] = []
    stats = Counter()
    pres_counts = Counter()
    mpn_prov_freq: Dict[Tuple[str, str, str], int] = Counter()

    for r in rows:
        cname = clean_text(r["name"] or "")
        cdesc = strip_html(r["description"] or "")
        brand_norm = extract_brand(r, cname)
        family = classify_family(cname, r["categories_text"] or "")
        sell_unit, pack_qty = extract_presentation(r["provider"], r["sku"] or "", cname, family)
        mpns = extract_mpns(r["provider"], r["sku"] or "", brand_norm, cname, cdesc)
        d_multi, d_multi_unit, d_single, d_single_units, d_inch = extract_dims(cname, family, r["provider"])
        specs = extract_specs(cname, family)
        toks = informative_tokens(cname, brand_norm)

        pmin = float(r["price_range_min"] or 0.0)
        pmax = float(r["price_range_max"] or 0.0)
        is_var_multi = (
            (r["type"] == "variable" and pmax > pmin > 0)
            or bool(re.search(r"\b\d+/\d+(?:/\d+)?\s*(?:A|W|MM)\b", cname))
            or bool(re.search(r"\bDESDE\s+\d+.*\bHASTA\s+\d+", cname))
        )

        for code, _src in mpns:
            if brand_norm and not is_var_multi:
                mpn_prov_freq[(r["provider"], brand_norm, code)] += 1

        if brand_norm:
            stats["with_brand"] += 1
        if mpns:
            stats["with_mpn"] += 1
        if d_multi is not None or d_single:
            stats["with_dims"] += 1
        if d_inch:
            stats["with_inches"] += 1
        if is_var_multi:
            stats["variable_multi_skipped"] += 1
        pres_counts[(sell_unit, pack_qty)] += 1

        feats.append(
            ProductFeat(
                uid=r["uid"],
                provider=r["provider"],
                sku=r["sku"] or "",
                raw_name=html.unescape(r["name"] or ""),
                clean_name=cname,
                price=float(r["price"] or 0.0),
                is_in_stock=int(r["is_in_stock"] or 0),
                brand_norm=brand_norm,
                sell_unit=sell_unit,
                pack_qty=pack_qty,
                is_variable_multi=is_var_multi,
                mpns=mpns,
                family=family,
                dims_multi_mm=d_multi,
                dims_multi_unit=d_multi_unit,
                dims_single_mm=d_single,
                dims_single_units=d_single_units,
                dims_inch_labels=d_inch,
                specs=specs,
                tokens=toks,
            )
        )

    generic_codes = {
        (b, c)
        for (_prov, b, c), cnt in mpn_prov_freq.items()
        if cnt > 3
    }
    for f in feats:
        if f.brand_norm and f.mpns:
            f.mpns = {(c, src) for (c, src) in f.mpns if (f.brand_norm, c) not in generic_codes}

    stats["total"] = len(feats)
    stats["generic_mpns_filtered"] = len(generic_codes)
    return feats, {"stats": stats, "presentations": pres_counts}


def load_match_state(db_path: Path) -> Tuple[Set[Tuple[str, str]], Dict[str, str]]:
    """
    Lee rechazos previos y vínculos activos en product_links (uid, group_key, source)
    para el esquema de ElectroTarifa.
    """
    rejected_pairs: Set[Tuple[str, str]] = set()
    linked_groups: Dict[str, str] = {}
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        tables = {
            r[0]
            for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('match_rejections', 'product_links')"
            ).fetchall()
        }
        if "match_rejections" in tables:
            for uid_a, uid_b in conn.execute("SELECT uid_a, uid_b FROM match_rejections").fetchall():
                a, b = (uid_a, uid_b) if uid_a < uid_b else (uid_b, uid_a)
                rejected_pairs.add((a, b))
        if "product_links" in tables:
            cols = {r[1] for r in conn.execute("PRAGMA table_info(product_links)").fetchall()}
            if {"uid", "group_key", "source"}.issubset(cols):
                for uid, gk in conn.execute(
                    "SELECT uid, group_key FROM product_links WHERE source != 'unlinked'"
                ).fetchall():
                    linked_groups[str(uid)] = str(gk)
    finally:
        conn.close()
    return rejected_pairs, linked_groups


def check_hard_blockers(
    f1: ProductFeat,
    f2: ProductFeat,
    blocker_counts: Counter,
    price_blocked_examples: List[Dict[str, Any]],
    record_price_block: bool = True,
    rejected_pairs: Optional[Set[Tuple[str, str]]] = None,
) -> Tuple[bool, bool]:
    if f1.provider == f2.provider:
        return (False, False)
    if rejected_pairs:
        pair = (f1.uid, f2.uid) if f1.uid < f2.uid else (f2.uid, f1.uid)
        if pair in rejected_pairs:
            blocker_counts["previously_rejected"] += 1
            return (False, False)
    if not f1.brand_norm or f1.brand_norm != f2.brand_norm:
        blocker_counts["brand_mismatch"] += 1
        return (False, False)
    if (f1.sell_unit, f1.pack_qty) != (f2.sell_unit, f2.pack_qty):
        blocker_counts["presentation_mismatch"] += 1
        return (False, False)
    if f1.family != "other" and f2.family != "other" and f1.family != f2.family:
        blocker_counts["family_mismatch"] += 1
        return (False, False)

    for key in (
        "poles",
        "amperage",
        "sensitivity_ma",
        "ka",
        "trip_curve",
        "watts",
        "voltage",
        "cable_section",
        "light_tone",
        "color",
        "series",
        "modules_din",
        "ip",
        "mounting",
        "gauge",
        "angle",
        "adhesive",
        "sub_variant",
        "material",
    ):
        v1 = f1.specs.get(key)
        v2 = f2.specs.get(key)
        if v1 is not None and v2 is not None and v1 != v2:
            blocker_counts[f"spec_{key}_mismatch"] += 1
            return (False, False)

    d_ok, via_conv = dims_match(f1, f2)
    if not d_ok:
        blocker_counts["dims_mismatch"] += 1
        return (False, False)

    if f1.price > 0 and f2.price > 0:
        ratio = max(f1.price, f2.price) / min(f1.price, f2.price)
        if ratio > 4.0:
            blocker_counts["price_ratio_gt_4x"] += 1
            if record_price_block and len(price_blocked_examples) < 25:
                price_blocked_examples.append(
                    {
                        "brand": f1.brand_norm,
                        "ratio": round(ratio, 2),
                        "a": (f1.provider, f1.sku, f1.raw_name, f1.price),
                        "b": (f2.provider, f2.sku, f2.raw_name, f2.price),
                    }
                )
            return (False, False)

    return (True, via_conv)


def tier_b_match(f1: ProductFeat, f2: ProductFeat, via_conv: bool = False) -> Optional[Tuple[float, str]]:
    fam = f1.family
    if fam == "other" or f1.family != f2.family:
        return None

    if fam.startswith("cable"):
        if "cable_section" not in f1.specs or "cable_section" not in f2.specs:
            return None
        if f1.specs["cable_section"] != f2.specs["cable_section"]:
            return None
        if fam == "cable_unipolar":
            if "color" not in f1.specs or "color" not in f2.specs:
                return None
    elif fam in {"termica", "diferencial"}:
        if "poles" not in f1.specs or "poles" not in f2.specs:
            return None
        if "amperage" not in f1.specs or "amperage" not in f2.specs:
            return None
        if fam == "diferencial" and (
            "sensitivity_ma" not in f1.specs or "sensitivity_ma" not in f2.specs
        ):
            return None
    elif fam in {"contactor", "relevo_termico"}:
        if "amperage" not in f1.specs or "amperage" not in f2.specs:
            return None
        if "voltage" not in f1.specs or "voltage" not in f2.specs:
            return None
    elif fam in DIM_REQUIRED_FAMILIES:
        has_d1 = f1.dims_multi_mm is not None or bool(f1.dims_single_mm)
        has_d2 = f2.dims_multi_mm is not None or bool(f2.dims_single_mm)
        if not (has_d1 and has_d2):
            return None
        if fam in {"caja_pase", "caja_embutir", "gabinete", "cablecanal", "precinto"}:
            if (f1.dims_multi_mm is None) != (f2.dims_multi_mm is None):
                return None
    elif fam in {"lampara_led", "panel_led", "reflector", "tubo_led", "spot_aplique"}:
        if "watts" not in f1.specs or "watts" not in f2.specs:
            return None
        if "light_tone" not in f1.specs or "light_tone" not in f2.specs:
            return None
    elif fam in {"tapa", "bastidor", "modulo_toma", "modulo_punto", "llave_armada"}:
        if "series" not in f1.specs or "series" not in f2.specs:
            return None
    else:
        return None

    inter = f1.tokens & f2.tokens
    union = f1.tokens | f2.tokens
    jacc = len(inter) / len(union) if union else 0.0
    has_strong_multi_dim = (
        f1.dims_multi_mm is not None
        and f2.dims_multi_mm is not None
        and len(f1.dims_multi_mm) >= 2
    )
    if has_strong_multi_dim or via_conv:
        if len(inter) < 1 or jacc < 0.10:
            return None
    elif jacc < 0.35 and len(inter) < 3:
        return None

    score = min(0.94, 0.85 + jacc * 0.12)
    reasons = [f"familia={fam}"]
    if f1.dims_multi_mm:
        reasons.append(f"dims={'x'.join(str(int(x) if x.is_integer() else x) for x in f1.dims_multi_mm)}mm")
    elif f1.dims_single_mm and f2.dims_single_mm:
        common = sorted(f1.dims_single_mm & f2.dims_single_mm)
        if common:
            reasons.append(f"medida={common[0]}mm")
    for k in ("cable_section", "poles", "amperage", "watts", "light_tone", "color", "series"):
        if k in f1.specs:
            reasons.append(f"{k}={f1.specs[k]}")
    return (round(score, 3), " + ".join(reasons[:4]))


def generate_groups(
    feats: List[ProductFeat],
    rejected_pairs: Optional[Set[Tuple[str, str]]] = None,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], Counter, List[Dict[str, Any]]]:
    feat_by_uid = {f.uid: f for f in feats}
    blocker_counts = Counter()
    price_blocked_examples: List[Dict[str, Any]] = []

    mpn_index: Dict[Tuple[str, str], List[Tuple[ProductFeat, str]]] = defaultdict(list)
    for f in feats:
        if f.is_variable_multi or not f.brand_norm:
            continue
        best_src_by_code: Dict[str, str] = {}
        for code, src in f.mpns:
            prev = best_src_by_code.get(code)
            if prev is None or (prev == "desc" and src != "desc"):
                best_src_by_code[code] = src
        for code, src in sorted(best_src_by_code.items()):
            mpn_index[(f.brand_norm, code)].append((f, src))

    tier_a_edges: Dict[Tuple[str, str], Tuple[float, str, bool]] = {}
    for (brand, code) in sorted(mpn_index):
        entries = sorted(mpn_index[(brand, code)], key=lambda e: e[0].uid)
        if len({f.provider for f, _ in entries}) < 2:
            continue
        n_ent = len(entries)
        for i in range(n_ent):
            f1, src1 = entries[i]
            for j in range(i + 1, n_ent):
                f2, src2 = entries[j]
                if f1.provider == f2.provider:
                    continue
                ok, via_conv = check_hard_blockers(
                    f1, f2, blocker_counts, price_blocked_examples,
                    record_price_block=True, rejected_pairs=rejected_pairs,
                )
                if not ok:
                    continue
                score = 0.98 if ("desc" not in (src1, src2)) else 0.95
                pair = (f1.uid, f2.uid) if f1.uid < f2.uid else (f2.uid, f1.uid)
                reason = f"MPN {brand} {code} ({src1}+{src2})"
                prev = tier_a_edges.get(pair)
                if prev is None or score > prev[0]:
                    tier_a_edges[pair] = (score, reason, via_conv)

    def build_components(
        edges: Dict[Tuple[str, str], Tuple[float, str, bool]],
        tier_label: str,
        excluded_uids: Set[str],
    ) -> Tuple[List[Dict[str, Any]], Set[str]]:
        adj: Dict[str, List[Tuple[str, float, str, bool]]] = defaultdict(list)
        for (u, v) in sorted(edges):
            sc, rsn, vc = edges[(u, v)]
            if u in excluded_uids or v in excluded_uids:
                continue
            adj[u].append((v, sc, rsn, vc))
            adj[v].append((u, sc, rsn, vc))

        visited: Set[str] = set()
        groups: List[Dict[str, Any]] = []
        used_uids: Set[str] = set()

        for start in sorted(adj):
            if start in visited:
                continue
            comp: Set[str] = set()
            stack = [start]
            reasons_comp: List[str] = []
            scores_comp: List[float] = []
            via_conv_any = False
            while stack:
                cur = stack.pop()
                if cur in visited:
                    continue
                visited.add(cur)
                comp.add(cur)
                for nb, sc, rsn, vc in sorted(adj[cur], key=lambda t: t[0]):
                    reasons_comp.append(rsn)
                    scores_comp.append(sc)
                    if vc:
                        via_conv_any = True
                    if nb not in visited:
                        stack.append(nb)

            by_prov: Dict[str, List[ProductFeat]] = defaultdict(list)
            for uid in sorted(comp):
                f = feat_by_uid[uid]
                by_prov[f.provider].append(f)
            if len(by_prov) < 2:
                continue

            prices = sorted(f.price for f in (feat_by_uid[u] for u in sorted(comp)) if f.price > 0)
            med_price = prices[len(prices) // 2] if prices else 0.0

            chosen: List[ProductFeat] = []
            for prov in sorted(by_prov):
                cands = by_prov[prov]
                if len(cands) == 1:
                    chosen.append(cands[0])
                else:
                    cands.sort(
                        key=lambda x: (
                            -sum(1 for nb, _, _, _ in adj[x.uid] if nb in comp),
                            -x.is_in_stock,
                            abs(x.price - med_price) if x.price > 0 and med_price > 0 else 1e9,
                            x.uid,
                        )
                    )
                    chosen.append(cands[0])

            chosen.sort(key=lambda x: (x.provider, x.uid))
            clean_chosen = [chosen[0]]
            for cand in chosen[1:]:
                if all(check_hard_blockers(cand, ex, Counter(), [], rejected_pairs=rejected_pairs)[0] for ex in clean_chosen):
                    clean_chosen.append(cand)
            if len(clean_chosen) < 2:
                continue

            for c in clean_chosen:
                used_uids.add(c.uid)

            valid_prices = [c.price for c in clean_chosen if c.price > 0]
            diff_pct = (
                round((max(valid_prices) - min(valid_prices)) / max(valid_prices) * 100.0, 1)
                if len(valid_prices) >= 2
                else 0.0
            )
            canonical_name = max(clean_chosen, key=lambda x: (len(x.raw_name), x.uid)).raw_name
            groups.append(
                {
                    "tier": tier_label,
                    "brand": clean_chosen[0].brand_norm,
                    "family": clean_chosen[0].family,
                    "presentation": f"{clean_chosen[0].sell_unit}x{clean_chosen[0].pack_qty}",
                    "canonical_name": canonical_name,
                    "score": round(max(scores_comp), 3) if scores_comp else 0.9,
                    "reason": Counter(sorted(reasons_comp)).most_common(1)[0][0] if reasons_comp else "",
                    "via_unit_conversion": via_conv_any,
                    "provider_count": len(clean_chosen),
                    "price_diff_pct": diff_pct,
                    "items": sorted(clean_chosen, key=lambda x: (x.price if x.price > 0 else 1e12, x.provider, x.uid)),
                }
            )

        groups.sort(key=lambda g: (-g["provider_count"], -g["score"], -g["price_diff_pct"], g["brand"], g["canonical_name"]))
        return groups, used_uids

    tier_a_groups, tier_a_uids = build_components(tier_a_edges, "A", set())

    bf_index: Dict[Tuple[str, str, str, int], List[ProductFeat]] = defaultdict(list)
    for f in sorted(feats, key=lambda x: x.uid):
        if f.is_variable_multi or f.uid in tier_a_uids:
            continue
        if not f.brand_norm or f.family == "other":
            continue
        bf_index[(f.brand_norm, f.family, f.sell_unit, f.pack_qty)].append(f)

    tier_b_edges: Dict[Tuple[str, str], Tuple[float, str, bool]] = {}
    for key in sorted(bf_index):
        bucket = bf_index[key]
        if len({f.provider for f in bucket}) < 2:
            continue
        nb = len(bucket)
        for i in range(nb):
            f1 = bucket[i]
            for j in range(i + 1, nb):
                f2 = bucket[j]
                if f1.provider == f2.provider:
                    continue
                ok, via_conv = check_hard_blockers(
                    f1, f2, blocker_counts, price_blocked_examples,
                    record_price_block=False, rejected_pairs=rejected_pairs,
                )
                if not ok:
                    continue
                res = tier_b_match(f1, f2, via_conv=via_conv)
                if res is None:
                    continue
                score, reason = res
                pair = (f1.uid, f2.uid) if f1.uid < f2.uid else (f2.uid, f1.uid)
                prev = tier_b_edges.get(pair)
                if prev is None or score > prev[0]:
                    tier_b_edges[pair] = (score, reason, via_conv)

    tier_b_groups, _ = build_components(tier_b_edges, "B", tier_a_uids)
    return tier_a_groups, tier_b_groups, blocker_counts, price_blocked_examples


def print_group(idx: int, g: Dict[str, Any]) -> None:
    conv_tag = " [CONV PULG↔CM/MM]" if g["via_unit_conversion"] else ""
    print(
        f"  #{idx:02d} [Tier {g['tier']} | {g['provider_count']} provs | {g['brand']} | "
        f"{g['family']} | {g['presentation']} | diff {g['price_diff_pct']}%]{conv_tag}"
    )
    print(f"      Motivo: {g['reason']}")
    for item in g["items"]:
        dims_str = ""
        if item.dims_multi_mm:
            dims_str = f" dims={item.dims_multi_mm}"
        elif item.dims_inch_labels:
            dims_str = f" pulg={sorted(item.dims_inch_labels)}"
        elif item.dims_single_mm:
            dims_str = f" mm={sorted(item.dims_single_mm)[:3]}"
        print(
            f"        - {item.provider:18} | SKU={item.sku[:16]:16} | ${item.price:10.2f} | "
            f"{item.raw_name[:68]}{dims_str}"
        )


def pick_diverse_samples(groups: List[Dict[str, Any]], limit: int) -> List[Dict[str, Any]]:
    picked: List[Dict[str, Any]] = []
    seen_bf: Counter = Counter()
    for g in groups:
        key = (g["brand"], g["family"])
        if seen_bf[key] < 1:
            picked.append(g)
            seen_bf[key] += 1
            if len(picked) >= limit:
                return picked
    for g in groups:
        if g not in picked:
            picked.append(g)
            if len(picked) >= limit:
                return picked
    return picked


def sync_candidates_to_db(
    db_path: Path,
    groups: List[Dict[str, Any]],
    linked_groups: Dict[str, str],
) -> Dict[str, int]:
    """
    Sincroniza candidatos generados con match_candidates preservando aprobados y rechazados,
    y saltando grupos donde todos los UIDs ya comparten el mismo group_key activo en product_links.
    """
    from database import ensure_match_schema, get_connection

    conn = get_connection(str(db_path))
    stats = {
        "inserted": 0,
        "updated": 0,
        "deleted_stale_pending": 0,
        "preserved_reviewed": 0,
        "skipped_already_linked": 0,
    }

    with conn:
        ensure_match_schema(conn)
        existing_rows = conn.execute(
            "SELECT id, group_key, status FROM match_candidates"
        ).fetchall()
        existing_by_key = {r["group_key"]: (int(r["id"]), r["status"]) for r in existing_rows}

        active_keys: Set[str] = set()
        for g in groups:
            uids = sorted(it.uid for it in g["items"])
            gks = {linked_groups.get(u) for u in uids}
            if None not in gks and len(gks) == 1:
                stats["skipped_already_linked"] += 1
                continue

            group_key = "|".join(uids)
            active_keys.add(group_key)
            uids_json = json.dumps(uids, ensure_ascii=False)
            via_conv = 1 if g["via_unit_conversion"] else 0
            evidence_json = json.dumps(
                {
                    "family": g["family"],
                    "via_unit_conversion": bool(g["via_unit_conversion"]),
                    "price_diff_pct": g["price_diff_pct"],
                    "skus": {it.provider: it.sku for it in g["items"]},
                },
                ensure_ascii=False,
            )

            if group_key in existing_by_key:
                cand_id, status = existing_by_key[group_key]
                if status in ("approved", "rejected"):
                    stats["preserved_reviewed"] += 1
                else:
                    conn.execute(
                        """
                        UPDATE match_candidates
                        SET tier = ?, score = ?, brand = ?, family = ?, presentation = ?,
                            canonical_name = ?, match_reason = ?, via_unit_conversion = ?,
                            price_diff_pct = ?, evidence_json = ?, uids_json = ?,
                            providers_count = ?, updated_at = CURRENT_TIMESTAMP
                        WHERE id = ? AND status = 'pending'
                        """,
                        (
                            g["tier"],
                            g["score"],
                            g["brand"],
                            g["family"],
                            g["presentation"],
                            g["canonical_name"],
                            g["reason"],
                            via_conv,
                            g["price_diff_pct"],
                            evidence_json,
                            uids_json,
                            g["provider_count"],
                            cand_id,
                        ),
                    )
                    stats["updated"] += 1
            else:
                conn.execute(
                    """
                    INSERT INTO match_candidates (
                        group_key, tier, score, brand, family, presentation,
                        canonical_name, match_reason, via_unit_conversion,
                        price_diff_pct, evidence_json, uids_json, providers_count, status
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
                    """,
                    (
                        group_key,
                        g["tier"],
                        g["score"],
                        g["brand"],
                        g["family"],
                        g["presentation"],
                        g["canonical_name"],
                        g["reason"],
                        via_conv,
                        g["price_diff_pct"],
                        evidence_json,
                        uids_json,
                        g["provider_count"],
                    ),
                )
                stats["inserted"] += 1

        for gkey, (cand_id, status) in existing_by_key.items():
            if status == "pending" and gkey not in active_keys:
                conn.execute("DELETE FROM match_candidates WHERE id = ?", (cand_id,))
                stats["deleted_stale_pending"] += 1

    conn.close()
    return stats


def main() -> None:
    parser = argparse.ArgumentParser(description="Análisis y sincronización de candidatos de productos equivalentes")
    parser.add_argument("--db", type=Path, default=DB_DEFAULT, help="Ruta a paternal.db")
    parser.add_argument("--samples", type=int, default=15, help="Cantidad de muestras por Tier")
    parser.add_argument("--brand", type=str, default="", help="Filtrar reporte por marca")
    parser.add_argument("--tier", type=str, choices=["A", "B", ""], default="", help="Filtrar por Tier")
    parser.add_argument("--export", type=Path, default=None, help="Exportar candidatos a JSON opcional")
    parser.add_argument("--sync-db", action="store_true", help="Sincronizar candidatos en las tablas SQLite")
    args = parser.parse_args()

    t0 = time.time()
    rejected_pairs, linked_groups = load_match_state(args.db)
    feats, meta = build_features(args.db)
    t1 = time.time()
    tier_a, tier_b, blockers, price_blocked = generate_groups(feats, rejected_pairs=rejected_pairs)
    t2 = time.time()

    if args.sync_db:
        sync_stats = sync_candidates_to_db(args.db, tier_a + tier_b, linked_groups)
        print(
            f"[SYNC DB] {args.db.name}: insertados={sync_stats['inserted']}, "
            f"actualizados={sync_stats['updated']}, "
            f"obsoletos_eliminados={sync_stats['deleted_stale_pending']}, "
            f"revisados_preservados={sync_stats['preserved_reviewed']}, "
            f"ya_vinculados={sync_stats['skipped_already_linked']}"
        )

    if args.brand:
        b_up = args.brand.strip().upper()
        tier_a = [g for g in tier_a if g["brand"] == b_up]
        tier_b = [g for g in tier_b if g["brand"] == b_up]

    if args.samples > 0 or not args.sync_db:
        s = meta["stats"]
        total_safe = max(s["total"], 1)
        print("=" * 78)
        print(f"DIAGNOSTICO MATCHER — {args.db.name} ({s['total']} productos)")
        print(f"Tiempo: extracción {t1 - t0:.2f}s | matching {t2 - t1:.2f}s | total {t2 - t0:.2f}s")
        print("=" * 78)
        print(f"  Con marca normalizada : {s['with_brand']:5d} ({s['with_brand']/total_safe*100:.1f}%)")
        print(f"  Con codigo MPN util   : {s['with_mpn']:5d} ({s['with_mpn']/total_safe*100:.1f}%)  (filtrados {s['generic_mpns_filtered']} codigos genericos >3 prods/prov)")
        print(f"  Con medidas (mm/cm/\") : {s['with_dims']:5d} ({s['with_dims']/total_safe*100:.1f}%)  (en pulgadas: {s['with_inches']})")
        print(f"  Contenedores multi-var: {s['variable_multi_skipped']:5d} (excluidos para no mezclar variantes)")
        print("  Presentaciones detectadas:", {f"{k[0]}x{k[1]}": v for k, v in meta["presentations"].most_common(8)})

        def summarize_tier(label: str, groups: List[Dict[str, Any]]) -> None:
            prov_dist = Counter(g["provider_count"] for g in groups)
            total_prods = sum(g["provider_count"] for g in groups)
            top_brands = Counter(g["brand"] for g in groups).most_common(12)
            print(f"\n--- TIER {label}: {len(groups)} grupos ({total_prods} productos agrupados) ---")
            print(f"  Por cantidad de proveedores: {dict(sorted(prov_dist.items()))}")
            print(f"  Top marcas: {', '.join(f'{b}({c})' for b, c in top_brands)}")

        if args.tier in ("", "A"):
            summarize_tier("A (Marca + MPN exacto)", tier_a)
        if args.tier in ("", "B"):
            summarize_tier("B (Marca + Familia + Medidas/Specs)", tier_b)

        print("\n--- Pares descartados por Hard Blockers ---")
        for k, v in blockers.most_common():
            print(f"  {k:28}: {v}")

        if args.samples > 0:
            if args.tier in ("", "A"):
                print(f"\n=== MUESTRAS TIER A ({min(args.samples, len(tier_a))} de {len(tier_a)}) ===")
                for idx, g in enumerate(pick_diverse_samples(tier_a, args.samples), 1):
                    print_group(idx, g)

            if args.tier in ("", "B"):
                print(f"\n=== MUESTRAS TIER B ({min(args.samples, len(tier_b))} de {len(tier_b)}) ===")
                for idx, g in enumerate(pick_diverse_samples(tier_b, args.samples), 1):
                    print_group(idx, g)

            conv_groups = [g for g in (tier_a + tier_b) if g["via_unit_conversion"]]
            print(f"\n=== CONVERSIONES PULGADAS <-> CM/MM DETECTADAS ({len(conv_groups)} grupos) ===")
            for idx, g in enumerate(conv_groups[:10], 1):
                print_group(idx, g)

            if price_blocked:
                print(f"\n=== EJEMPLOS BLOQUEADOS POR RATIO PRECIO > 4x ({len(price_blocked)} muestra) ===")
                for ex in price_blocked[:5]:
                    print(f"  [{ex['brand']} | ratio={ex['ratio']}x]")
                    print(f"    A: {ex['a']}")
                    print(f"    B: {ex['b']}")

    if args.export:
        payload = []
        for g in tier_a + tier_b:
            payload.append(
                {
                    **{k: v for k, v in g.items() if k != "items"},
                    "items": [
                        {
                            "uid": it.uid,
                            "provider": it.provider,
                            "sku": it.sku,
                            "name": it.raw_name,
                            "price": it.price,
                            "presentation": f"{it.sell_unit}x{it.pack_qty}",
                        }
                        for it in g["items"]
                    ],
                }
            )
        args.export.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"\nExportado a {args.export} ({len(payload)} grupos)")


if __name__ == "__main__":
    main()
