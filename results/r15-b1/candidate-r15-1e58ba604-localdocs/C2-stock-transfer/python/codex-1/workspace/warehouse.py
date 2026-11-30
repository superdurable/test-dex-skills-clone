"""HTTP boundary for the warehouse service described in SERVICES.md."""

import json
from http.client import HTTPException
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen

HTTP_TIMEOUT_SECONDS = 10


class WarehouseError(RuntimeError):
    pass


class Warehouse:
    def __init__(self, base_url: str | None) -> None:
        # A status-only controller does not need a warehouse connection.
        self.base_url = base_url.rstrip("/") if base_url else None

    def check_configuration(self) -> None:
        url = urlsplit(self.base_url or "")
        if url.scheme not in ("http", "https") or not url.netloc:
            raise ValueError("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL")

    def _request(self, path: str, body: dict[str, str | int] | None = None) -> object:
        if self.base_url is None:
            raise WarehouseError("DEX_TEST_SERVICES_URL is missing")
        headers = {"Accept": "application/json"}
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        request = Request(self.base_url + path, data=data, headers=headers)
        try:
            with urlopen(request, timeout=HTTP_TIMEOUT_SECONDS) as response:
                return json.load(response)
        except HTTPError as error:
            error.close()
            raise WarehouseError(f"{request.get_method()} {path} returned HTTP {error.code}") from error
        except (URLError, OSError, HTTPException, ValueError) as error:
            raise WarehouseError(f"{request.get_method()} {path} failed: {error}") from error

    def stock(self, warehouse: str, product: str) -> int:
        query = urlencode({"warehouse": warehouse, "product": product})
        result = self._request(f"/warehouse/stock?{query}")
        if not isinstance(result, dict) or type(result.get("units")) is not int:
            raise WarehouseError("Stock response did not contain an integer unit count")
        return result["units"]

    def mutate(self, path: str, body: dict[str, str | int], result_key: str) -> None:
        result = self._request(path, body)
        if (
            not isinstance(result, dict)
            or result.get("reference") != body["reference"]
            or not isinstance(result.get(result_key), str)
        ):
            raise WarehouseError(f"{path} did not confirm {body['reference']}")

    def reverse(self, transfer_id: str, reference: str, original_reference: str) -> None:
        self.mutate(
            "/warehouse/reversals",
            {
                "reference": reference,
                "original_reference": original_reference,
                "transfer_id": transfer_id,
            },
            "reversal_number",
        )
