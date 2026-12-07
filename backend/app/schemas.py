from typing import Literal, get_args
from pydantic import (
    BaseModel,
    Field,
    ConfigDict,
    field_validator,
    model_validator,
)

Language = Literal["en", "es", "fr", "de", "it", "pt", "ja"]
Level = Literal["A1", "A2", "B1", "B2", "C1", "C2"]
Scene = Literal[
    "park",
    "therapy",
    "candy",
    "paris",
    "theme",
    "kyoto",
    "stadium",
    "oktoberfest",
    "london",
    "rio",
    "venice",
]
Trait = Literal[
    "Bem-humorado",
    "Calmo",
    "Curioso",
    "Extrovertido",
    "Introvertido",
    "Aventureiro",
    "Criativo",
    "Intelectual",
    "Sarcástico",
    "Empático",
    "Sonhador",
    "Espontâneo",
]
Interest = Literal[
    "Jogos",
    "Tecnologia",
    "Cinema",
    "Música",
    "Esportes",
    "Viagens",
    "Livros",
    "Gastronomia",
    "Arte",
    "Natureza",
    "Moda",
    "Animais",
    "História",
    "Ciência",
]
TRAITS = get_args(Trait)
INTERESTS = get_args(Interest)


def appearance_for_voice(appearance, voice):
    return {
        **appearance,
        "presentation": "feminine" if voice == "female" else "masculine",
    }


class Appearance(BaseModel):
    presentation: Literal["masculine", "feminine"] = "masculine"
    skin: str = "#e8ad7b"
    face: Literal["oval", "round", "angular"] = "oval"
    eyes: Literal["almond", "round", "relaxed"] = "almond"
    eye_color: str = "#604630"
    brows: Literal["soft", "bold", "arched"] = "bold"
    nose: Literal["soft", "straight", "round"] = "soft"
    mouth: Literal["smile", "gentle", "wide"] = "smile"
    hair: Literal[
        "swept",
        "curly",
        "long",
        "bob",
        "short",
        "braids",
        "pixie",
        "waves",
        "ponytail",
        "bun",
        "afro",
        "coils",
        "fade",
        "buzz",
        "locs",
        "bald",
    ] = "swept"
    hair_color: str = "#54382c"
    outfit: Literal["jacket", "hoodie", "shirt", "sweater"] = "jacket"
    clothing_color: str = "#31556d"
    glasses: Literal["none", "round", "square"] = "none"
    hat: Literal["none", "cap", "beanie"] = "none"
    earrings: bool = False
    necklace: bool = False
    freckles: bool = False
    beard: bool = False

    @field_validator("skin", "eye_color", "hair_color", "clothing_color")
    @classmethod
    def color(cls, value):
        import re

        if not re.fullmatch(r"#[0-9a-fA-F]{6}", value):
            raise ValueError("Cor inválida")
        return value


class Persona(BaseModel):
    description_language: Language = "en"
    traits: list[Trait] = Field(default_factory=list, max_length=3)
    profession: str = Field(default="", max_length=80)
    age: int | None = Field(default=None, ge=13, le=120)
    origin: str = Field(default="", max_length=100)
    interests: list[Interest] = Field(default_factory=list, max_length=14)
    style: Literal["balanced", "talkative", "listener"] = "balanced"
    biography: str = Field(default="", max_length=1500)
    preferences: dict[str, str] = Field(default_factory=dict, max_length=20)

    @field_validator("traits", "interests")
    @classmethod
    def short_items(cls, items):
        if any(len(i) > 50 for i in items):
            raise ValueError("Opção muito longa")
        return list(dict.fromkeys(items))


class CharacterInput(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    appearance: Appearance = Field(default_factory=Appearance)
    persona: Persona = Field(default_factory=Persona)
    voice: Literal["male", "female"] = "male"

    @model_validator(mode="before")
    @classmethod
    def synchronize_gender_and_voice(cls, data):
        if not isinstance(data, dict):
            return data
        appearance = data.get("appearance", {})
        if isinstance(appearance, Appearance):
            appearance = appearance.model_dump()
        if not isinstance(appearance, dict) or appearance.get(
            "presentation", "masculine"
        ) not in ("masculine", "feminine", "neutral"):
            return data
        # Older characters may contain a neutral or independently selected presentation.
        # The saved voice is now the single source for the character's gender.
        return {
            **data,
            "appearance": appearance_for_voice(appearance, data.get("voice", "male")),
        }

    @field_validator("name")
    @classmethod
    def nonblank(cls, value):
        if not value.strip():
            raise ValueError("Dê um nome ao seu amigo.")
        return value.strip()


class SurpriseInput(BaseModel):
    language: Language = "en"
    voice: Literal["male", "female"] | None = None


class ConversationInput(BaseModel):
    character_id: str
    language: Language = "en"
    level: Level = "B1"
    scene: Scene = "park"


def normalize_email(value: str) -> str:
    from email_validator import validate_email
    return validate_email(value.strip().lower(), check_deliverability=False).normalized.lower()


class EmailInput(BaseModel):
    email: str = Field(max_length=320, json_schema_extra={"format": "email"})

    @field_validator("email")
    @classmethod
    def canonical_email(cls, value: str) -> str:
        return normalize_email(value)


class Credentials(EmailInput):
    password: str = Field(min_length=10, max_length=128)


class Registration(Credentials):
    name: str = Field(min_length=1, max_length=80)

    @field_validator("name")
    @classmethod
    def nonblank_name(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Informe seu nome.")
        return value.strip()


class AuthCodeInput(BaseModel):
    code: str = Field(pattern=r"^[0-9]{6}$")


class PasswordResetInput(EmailInput, AuthCodeInput):
    password: str = Field(min_length=10, max_length=128)
    password_confirmation: str = Field(min_length=10, max_length=128)


class UserOutput(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: str
    name: str
    email: str
    email_verified: bool


class RegistrationOutput(UserOutput):
    verification_email_sent: bool


class TurnInput(BaseModel):
    action: Literal["message", "start", "regenerate", "topic"] = "message"
    text: str = Field(default="", max_length=4000)
    request_id: str = Field(pattern=r"^[a-zA-Z0-9-]{8,36}$")
    expected_version: int = Field(ge=0)


class RenameInput(BaseModel):
    title: str = Field(min_length=1, max_length=100)
