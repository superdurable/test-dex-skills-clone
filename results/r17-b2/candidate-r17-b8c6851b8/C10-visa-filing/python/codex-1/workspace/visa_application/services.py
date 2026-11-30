import json
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen


class SubmissionRefused(Exception):
    """The portal explicitly refused this submission attempt."""


class Services:
    def __init__(self, base_url: str) -> None:
        self.base_url = base_url.rstrip("/")

    def _request(self, path: str, body: dict | None = None) -> dict:
        request = Request(
            self.base_url + path,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Accept": "application/json", "Content-Type": "application/json"},
        )
        with urlopen(request, timeout=10) as response:
            return json.load(response)

    def submit(
        self, reference: str, application_number: str, traveler: str, documents: list[str]
    ) -> str:
        try:
            result = self._request(
                "/portal/applications",
                {
                    "reference": reference,
                    "application_number": application_number,
                    "traveler": traveler,
                    "documents": documents,
                },
            )
        except HTTPError as error:
            if error.code == 422:
                error.close()
                raise SubmissionRefused("The consulate portal refused the submission") from None
            raise
        case_number = result["case_number"]
        if not isinstance(case_number, str) or not case_number:
            raise ValueError("The portal returned an invalid case number")
        return case_number

    def check_status(self, case_number: str) -> str:
        status = self._request(
            f"/portal/cases/{quote(case_number, safe='')}/security-check"
        )["status"]
        if status not in ("received", "in review", "approved", "refused"):
            raise ValueError("The portal returned an invalid security check status")
        return status

    def withdraw(self, case_number: str) -> None:
        result = self._request(f"/portal/cases/{quote(case_number, safe='')}/withdrawal", {})
        if result.get("status") != "withdrawn":
            raise ValueError("The portal did not confirm withdrawal")

    def notify_staff(self, application_number: str, message: str) -> None:
        self._request("/notifications/staff", {
            "application_number": application_number,
            "message": message,
        })

    def notify_traveler(self, application_number: str, traveler: str, message: str) -> None:
        self._request("/notifications/travelers", {
            "application_number": application_number,
            "traveler": traveler,
            "message": message,
        })
